import { generateKeyPairSync, type JsonWebKey } from "node:crypto";
import { sign } from "jsonwebtoken";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_XLT_TOKEN_CONFIG, type XltAuditEvent } from "@xlt-token/core";
import {
  JwtStrategy,
  createJwksKeySource,
  createJwtStrategyConfig,
  type JwksFetchLike,
  type JwksKeySource,
} from "../src/index.js";

const MOCK_JWKS_URL = "http://localhost/.well-known/jwks.json";
const MOCK_JWKS_URL_WITH_QUERY = "http://localhost/.well-known/jwks.json?apiKey=super-secret-query";
const MOCK_ISSUER = "xlt-idp";

function generateRsaKeyPair(kid: string, alg: "RS256" | "RS384" | "RS512" = "RS256") {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk: JsonWebKey & { kid: string; alg: string; use: string } = {
    ...(publicKey.export({ format: "jwk" }) as JsonWebKey),
    kid,
    alg,
    use: "sig",
  };
  return { kid, alg, privateKey, publicKey, jwk };
}

function generateEcKeyPair(kid: string, alg: "ES256" | "ES384" = "ES256") {
  const namedCurve = alg === "ES384" ? "P-384" : "P-256";
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve });
  const jwk: JsonWebKey & { kid: string; alg: string; use: string } = {
    ...(publicKey.export({ format: "jwk" }) as JsonWebKey),
    kid,
    alg,
    use: "sig",
  };
  return { kid, alg, privateKey, publicKey, jwk };
}

function createJsonResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

describe("createJwksKeySource & JwtStrategy JWKS integration", () => {
  const disposables: JwksKeySource[] = [];

  afterEach(() => {
    while (disposables.length > 0) {
      disposables.pop()?.dispose();
    }
    vi.useRealTimers();
  });

  it("支持真实 RSA (RS256) 与 EC (ES256) JWK 动态验签、缓存命中与 TTL 刷新", async () => {
    const rsa = generateRsaKeyPair("rsa-1", "RS256");
    const ec = generateEcKeyPair("ec-1", "ES256");
    let nowMs = 1_700_000_000_000;
    let fetchCalls = 0;

    const fetchMock: JwksFetchLike = async () => {
      fetchCalls += 1;
      return createJsonResponse({ keys: [rsa.jwk, ec.jwk] });
    };

    const keySource = createJwksKeySource({
      url: MOCK_JWKS_URL,
      cacheTtlSeconds: 60,
      fetch: fetchMock,
      now: () => nowMs,
    });
    disposables.push(keySource);

    const strategy = new JwtStrategy(
      createJwtStrategyConfig({
        keySource,
        issuer: MOCK_ISSUER,
        audience: "xlt-app",
      }),
    );

    const rsaToken = sign({ sub: "u-rsa", jti: "jti-rsa" }, rsa.privateKey, {
      algorithm: "RS256",
      keyid: rsa.kid,
      issuer: MOCK_ISSUER,
      audience: "xlt-app",
    });
    const ecToken = sign({ sub: "u-ec", jti: "jti-ec" }, ec.privateKey, {
      algorithm: "ES256",
      keyid: ec.kid,
      issuer: MOCK_ISSUER,
      audience: "xlt-app",
    });

    // 首次验证触发一次 JWKS 拉取
    expect((await strategy.verifyTokenAsync(rsaToken)).sub).toBe("u-rsa");
    expect(fetchCalls).toBe(1);

    // 缓存命中不产生额外网络请求，且同步 verifyToken 也可命中内存缓存
    expect((await strategy.verifyTokenAsync(ecToken)).sub).toBe("u-ec");
    expect(strategy.verifyToken(rsaToken).jti).toBe("jti-rsa");
    expect(fetchCalls).toBe(1);

    // TTL 过期后重新拉取
    nowMs += 61_000;
    expect((await strategy.verifyTokenAsync(ecToken)).jti).toBe("jti-ec");
    expect(fetchCalls).toBe(2);

    // 纯验证模式（未配置静态 activeKey）签发时明确报错
    expect(() => strategy.createToken("u1", DEFAULT_XLT_TOKEN_CONFIG)).toThrow(/activeKey/i);
  });

  it("静态 keys 优先于 keySource", async () => {
    const strongSecret = "static-priority-secret-at-least-32-bytes-long";
    const rsa = generateRsaKeyPair("shared-kid", "RS256");
    let fetchCalls = 0;

    const keySource = createJwksKeySource({
      url: MOCK_JWKS_URL,
      fetch: async () => {
        fetchCalls += 1;
        return createJsonResponse({ keys: [rsa.jwk] });
      },
    });
    disposables.push(keySource);

    const strategy = new JwtStrategy(
      createJwtStrategyConfig({
        activeKid: "shared-kid",
        keys: [{ kid: "shared-kid", algorithm: "HS256", secret: strongSecret }],
        keySource,
      }),
    );

    const staticToken = strategy.createToken("u-static", DEFAULT_XLT_TOKEN_CONFIG);
    const verified = await strategy.verifyTokenAsync(staticToken);

    expect(verified.sub).toBe("u-static");
    expect(fetchCalls).toBe(0);
  });

  it("严格拒绝 JWKS 中的 oct 对称密钥、HS* 算法与未知算法", async () => {
    const maliciousPayloads: Array<{ label: string; keys: unknown[]; expected: RegExp }> = [
      {
        label: "kty=oct",
        keys: [{ kty: "oct", kid: "sym-1", alg: "HS256", k: "c2VjcmV0" }],
        expected: /oct/i,
      },
      {
        label: "alg=HS256 on RSA",
        keys: [{ ...generateRsaKeyPair("bad-hs").jwk, alg: "HS256" }],
        expected: /HMAC/i,
      },
      {
        label: "unsupported alg PS256",
        keys: [{ ...generateRsaKeyPair("bad-alg").jwk, alg: "PS256" }],
        expected: /unsupported algorithm/i,
      },
      {
        label: "EC curve mismatch",
        keys: [{ ...generateEcKeyPair("bad-crv", "ES384").jwk, alg: "ES256" }],
        expected: /curve/i,
      },
    ];

    for (const tc of maliciousPayloads) {
      const keySource = createJwksKeySource({
        url: MOCK_JWKS_URL,
        fetch: async () => createJsonResponse({ keys: tc.keys }),
      });
      disposables.push(keySource);

      await expect(keySource.refresh(), tc.label).rejects.toThrow(tc.expected);
      expect(keySource.getHealth().keyCount).toBe(0);
    }
  });

  it("并发未知 kid miss 单飞合并为一次网络请求，并遵守最小刷新间隔防风暴", async () => {
    const rsa1 = generateRsaKeyPair("kid-1", "RS256");
    const rsa2 = generateRsaKeyPair("kid-2", "RS256");
    let nowMs = 1_700_000_000_000;
    let currentKeys = [rsa1.jwk];
    let fetchCalls = 0;
    let releaseSecondFetch: (() => void) | null = null;

    const keySource = createJwksKeySource({
      url: MOCK_JWKS_URL,
      cacheTtlSeconds: 300,
      minRefreshIntervalSeconds: 15,
      now: () => nowMs,
      fetch: async () => {
        fetchCalls += 1;
        if (fetchCalls === 2) {
          await new Promise<void>((resolve) => {
            releaseSecondFetch = resolve;
          });
        }
        return createJsonResponse({ keys: currentKeys });
      },
    });
    disposables.push(keySource);

    const strategy = new JwtStrategy(createJwtStrategyConfig({ keySource }));

    // 预热装载 kid-1
    await keySource.refresh();
    expect(fetchCalls).toBe(1);

    // 轮换出 kid-2，推进时间超过 minRefreshIntervalSeconds
    currentKeys = [rsa1.jwk, rsa2.jwk];
    nowMs += 20_000;

    const tokenKid2 = sign({ sub: "u2", jti: "jti-2" }, rsa2.privateKey, {
      algorithm: "RS256",
      keyid: "kid-2",
    });

    // 5 个并发未知 kid 请求同时到达
    const pending = Array.from({ length: 5 }, () => strategy.verifyTokenAsync(tokenKid2));
    // 等待微任务让第一个 fetch 启动
    await Promise.resolve();
    releaseSecondFetch?.();

    const results = await Promise.all(pending);
    expect(results.every((r) => r.sub === "u2")).toBe(true);
    expect(fetchCalls).toBe(2);

    // 在最小刷新间隔内再次收到不存在的 kid，不触发网络风暴
    const unknownToken = sign({ sub: "u3", jti: "jti-3" }, rsa2.privateKey, {
      algorithm: "RS256",
      keyid: "kid-never-exists",
    });
    await expect(strategy.verifyTokenAsync(unknownToken)).rejects.toThrow(
      'JWT key "kid-never-exists" is not configured',
    );
    expect(fetchCalls).toBe(2);
  });

  it("支持密钥轮换移除宽限期 removedKeyGraceSeconds 与脱敏轮换审计事件", async () => {
    const rsa1 = generateRsaKeyPair("kid-old", "RS256");
    const rsa2 = generateRsaKeyPair("kid-new", "RS256");
    let nowMs = 1_700_000_000_000;
    let currentKeys = [rsa1.jwk];
    const events: XltAuditEvent[] = [];

    const keySource = createJwksKeySource({
      url: MOCK_JWKS_URL_WITH_QUERY,
      cacheTtlSeconds: 60,
      removedKeyGraceSeconds: 30,
      now: () => nowMs,
      eventSink: { emit: (event) => events.push(event) },
      fetch: async () => createJsonResponse({ keys: currentKeys }),
    });
    disposables.push(keySource);

    const strategy = new JwtStrategy(createJwtStrategyConfig({ keySource }));
    const oldToken = sign({ sub: "u1", jti: "jti-old" }, rsa1.privateKey, {
      algorithm: "RS256",
      keyid: "kid-old",
    });
    const newToken = sign({ sub: "u1", jti: "jti-new" }, rsa2.privateKey, {
      algorithm: "RS256",
      keyid: "kid-new",
    });

    await strategy.verifyTokenAsync(oldToken);

    // 轮换：移除 kid-old，新增 kid-new
    currentKeys = [rsa2.jwk];
    nowMs += 61_000;
    expect((await strategy.verifyTokenAsync(newToken)).jti).toBe("jti-new");

    // 宽限期内旧 kid 仍可验证
    nowMs += 15_000;
    expect((await strategy.verifyTokenAsync(oldToken)).jti).toBe("jti-old");
    expect(keySource.getHealth().graceKeyCount).toBe(1);

    // 宽限期过期后旧 kid 被拒绝
    nowMs += 20_000;
    await expect(strategy.verifyTokenAsync(oldToken)).rejects.toThrow(
      'JWT key "kid-old" is not configured',
    );
    expect(keySource.getHealth().graceKeyCount).toBe(0);

    // 审计事件检查：含轮换与移除事件，且不含 query 密钥或 JWK 原文
    expect(events).toContainEqual(
      expect.objectContaining({
        schemaVersion: 1,
        type: "key.jwks_refreshed",
        addedKids: ["kid-new"],
        removedKids: ["kid-old"],
        source: MOCK_JWKS_URL,
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        schemaVersion: 1,
        type: "key.jwks_key_removed",
        kid: "kid-old",
        algorithm: "RS256",
      }),
    );
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain("super-secret-query");
    expect(serialized).not.toContain(oldToken);
    expect(serialized).not.toContain(String(rsa1.jwk.n));
  });

  it("故障注入：启动期 fail-closed、运行期 staleIfErrorSeconds 降级与恢复", async () => {
    const rsa = generateRsaKeyPair("kid-1", "RS256");
    const token = sign({ sub: "u1", jti: "jti-1" }, rsa.privateKey, {
      algorithm: "RS256",
      keyid: "kid-1",
    });

    // 1. 启动期失败：默认 fail-closed
    const coldEvents: XltAuditEvent[] = [];
    const coldSource = createJwksKeySource({
      url: MOCK_JWKS_URL,
      staleIfErrorSeconds: 120,
      eventSink: { emit: (e) => coldEvents.push(e) },
      fetch: async () => createJsonResponse({}, 503),
    });
    disposables.push(coldSource);

    const coldStrategy = new JwtStrategy(createJwtStrategyConfig({ keySource: coldSource }));
    await expect(coldStrategy.verifyTokenAsync(token)).rejects.toThrow(/503/);
    expect(coldSource.getHealth()).toMatchObject({
      status: "unhealthy",
      keyCount: 0,
      stale: false,
    });
    expect(coldEvents).toContainEqual(
      expect.objectContaining({
        type: "key.jwks_refresh_failed",
        outcome: "failure",
      }),
    );

    // 2. 运行期失败：stale 窗口内降级可用，超窗后 fail-closed，恢复后回到 healthy
    let nowMs = 1_700_000_000_000;
    let shouldFail = false;
    const runtimeEvents: XltAuditEvent[] = [];
    const runtimeSource = createJwksKeySource({
      url: MOCK_JWKS_URL,
      cacheTtlSeconds: 60,
      staleIfErrorSeconds: 120,
      now: () => nowMs,
      eventSink: { emit: (e) => runtimeEvents.push(e) },
      fetch: async () => {
        if (shouldFail) {
          throw new Error("network timeout");
        }
        return createJsonResponse({ keys: [rsa.jwk] });
      },
    });
    disposables.push(runtimeSource);
    const runtimeStrategy = new JwtStrategy(createJwtStrategyConfig({ keySource: runtimeSource }));

    // 首次成功
    expect((await runtimeStrategy.verifyTokenAsync(token)).sub).toBe("u1");
    expect(runtimeSource.getHealth()).toMatchObject({
      status: "healthy",
      stale: false,
      lastError: null,
    });

    // TTL 过期但仍在 staleIfErrorSeconds 窗口内，端点故障 -> 降级放行
    shouldFail = true;
    nowMs += 70_000;
    expect((await runtimeStrategy.verifyTokenAsync(token)).sub).toBe("u1");
    expect(runtimeSource.getHealth()).toMatchObject({
      status: "degraded",
      stale: true,
      lastError: "network timeout",
    });
    expect(runtimeEvents).toContainEqual(
      expect.objectContaining({
        type: "key.jwks_refresh_failed",
        outcome: "degraded",
      }),
    );

    // 超过 cacheTtlSeconds + staleIfErrorSeconds -> fail-closed
    nowMs += 130_000;
    await expect(runtimeStrategy.verifyTokenAsync(token)).rejects.toThrow(/network timeout/);
    expect(runtimeSource.getHealth()).toMatchObject({
      status: "unhealthy",
      stale: true,
    });

    // 端点恢复 -> 回到 healthy
    shouldFail = false;
    expect((await runtimeStrategy.verifyTokenAsync(token)).sub).toBe("u1");
    expect(runtimeSource.getHealth()).toMatchObject({
      status: "healthy",
      stale: false,
      lastError: null,
    });
  });

  it("key.used 密钥使用审计默认关闭，开启后按采样率输出脱敏事件", async () => {
    const secret = "usage-audit-hmac-secret-at-least-32-bytes-long";

    // 默认关闭：不产生 key.used 事件
    const defaultEvents: XltAuditEvent[] = [];
    const defaultStrategy = new JwtStrategy(
      createJwtStrategyConfig({
        activeKid: "kid-1",
        keys: [{ kid: "kid-1", algorithm: "HS256", secret }],
        eventSink: { emit: (e) => defaultEvents.push(e) },
      }),
    );
    const token1 = defaultStrategy.createToken("u1", DEFAULT_XLT_TOKEN_CONFIG);
    defaultStrategy.verifyToken(token1);
    expect(defaultEvents).toHaveLength(0);

    // 开启且 sampleRate=1：记录 sign 与 verify，不含原始 token 或密钥
    const enabledEvents: XltAuditEvent[] = [];
    const enabledStrategy = new JwtStrategy(
      createJwtStrategyConfig({
        activeKid: "kid-1",
        keys: [{ kid: "kid-1", algorithm: "HS256", secret }],
        eventSink: { emit: (e) => enabledEvents.push(e) },
        keyUsageAudit: { enabled: true, sampleRate: 1 },
      }),
    );
    const token2 = enabledStrategy.createToken("u2", DEFAULT_XLT_TOKEN_CONFIG);
    await enabledStrategy.verifyTokenAsync(token2);

    expect(enabledEvents).toContainEqual(
      expect.objectContaining({
        schemaVersion: 1,
        type: "key.used",
        kid: "kid-1",
        algorithm: "HS256",
        action: "sign",
        outcome: "success",
      }),
    );
    expect(enabledEvents).toContainEqual(
      expect.objectContaining({
        schemaVersion: 1,
        type: "key.used",
        kid: "kid-1",
        algorithm: "HS256",
        action: "verify",
        outcome: "success",
      }),
    );
    const serialized = JSON.stringify(enabledEvents);
    expect(serialized).not.toContain(token2);
    expect(serialized).not.toContain(secret);

    // sampleRate=0 时不发射
    const zeroEvents: XltAuditEvent[] = [];
    const zeroStrategy = new JwtStrategy(
      createJwtStrategyConfig({
        activeKid: "kid-1",
        keys: [{ kid: "kid-1", algorithm: "HS256", secret }],
        eventSink: { emit: (e) => zeroEvents.push(e) },
        keyUsageAudit: { enabled: true, sampleRate: 0 },
      }),
    );
    const token3 = zeroStrategy.createToken("u3", DEFAULT_XLT_TOKEN_CONFIG);
    zeroStrategy.verifyToken(token3);
    expect(zeroEvents).toHaveLength(0);
  });

  it("支持后台定时刷新 refreshIntervalSeconds 并可通过 dispose 清理", async () => {
    vi.useFakeTimers();
    const rsa = generateRsaKeyPair("kid-timer", "RS256");
    let fetchCalls = 0;

    const keySource = createJwksKeySource({
      url: MOCK_JWKS_URL,
      cacheTtlSeconds: 60,
      refreshIntervalSeconds: 30,
      fetch: async () => {
        fetchCalls += 1;
        return createJsonResponse({ keys: [rsa.jwk] });
      },
    });
    disposables.push(keySource);

    await vi.advanceTimersByTimeAsync(30_000);
    expect(fetchCalls).toBe(1);

    keySource.dispose();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchCalls).toBe(1);
  });
});
