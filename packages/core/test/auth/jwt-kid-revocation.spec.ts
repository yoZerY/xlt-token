import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_XLT_TOKEN_CONFIG,
  MemoryStore,
  StpLogic,
  StpUtil,
  XltTokenKeys,
  createMockHttpContext,
  setStpLogic,
  type TokenStrategy,
  type XltAuditEvent,
} from "../../src/index.js";

function createMockJwtStrategy(initialKid = "kid-1") {
  let activeKid = initialKid;
  const verifyAsyncSpy = vi.fn();

  function buildToken(sub: string, jti: string, kid: string): string {
    const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT", kid })).toString(
      "base64url",
    );
    const payload = Buffer.from(JSON.stringify({ sub, jti })).toString("base64url");
    return `${header}.${payload}.mock-sig`;
  }

  function parsePayload(token: string): { sub: string; jti: string } {
    const parts = token.split(".");
    if (parts.length !== 3) throw new Error("malformed jwt");
    return JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as {
      sub: string;
      jti: string;
    };
  }

  const strategy: TokenStrategy<{ sub: string; jti: string }> = {
    kind: "jwt",
    generateToken(payload) {
      return buildToken(payload.sub, payload.jti, activeKid);
    },
    createToken(loginId) {
      return buildToken(loginId, randomUUID(), activeKid);
    },
    verifyToken(token) {
      return parsePayload(token);
    },
    async verifyTokenAsync(token) {
      verifyAsyncSpy(token);
      return parsePayload(token);
    },
  };

  return {
    strategy,
    verifyAsyncSpy,
    setActiveKid(kid: string) {
      activeKid = kid;
    },
  };
}

describe("JWT 按 kid 紧急撤销、异步验签与审计来源区分", () => {
  it("XltTokenKeys.jwtKidRevokedKey 使用独立键空间且不与黑名单或 lifecycle 冲突", () => {
    const keys = new XltTokenKeys("xlt-token");
    const kidKey = keys.jwtKidRevokedKey("kid-1");
    expect(kidKey).toBe("xlt-token:jwt-kid-revoked:kid-1");
    expect(kidKey).not.toBe(keys.jwtBlacklistKey("kid-1"));
    expect(kidKey).not.toBe(keys.tokenFamilyLookupKey("kid-1"));
  });

  it("revokeJwtKid 拒绝该 kid 全部 Token 的校验、查询与刷新，restoreJwtKid 后恢复可用", async () => {
    const store = new MemoryStore();
    const { strategy, setActiveKid, verifyAsyncSpy } = createMockJwtStrategy("kid-1");
    const events: XltAuditEvent[] = [];

    const logic = new StpLogic(
      {
        ...DEFAULT_XLT_TOKEN_CONFIG,
        lifecycle: {
          expiration: { ttl: 3600 },
          refresh: { enabled: true, ttl: 7200 },
          revoke: { ttl: 7200 },
        },
      },
      store,
      strategy,
      { emit: (e) => events.push(e) },
    );

    const tokenKid1A = await logic.login("u1", { device: "web" });
    const tokenKid1B = await logic.login("u2", { device: "ios" });

    setActiveKid("kid-2");
    const tokenKid2 = await logic.login("u3", { device: "web" });

    // 验证 TokenStoreAdapter 优先调用 verifyTokenAsync
    expect(await logic.getLoginIdByToken(tokenKid1A)).toBe("u1");
    expect(verifyAsyncSpy).toHaveBeenCalled();

    // 撤销 kid-1
    await logic.revokeJwtKid("kid-1", 3600, "KEY_COMPROMISED");
    expect(await logic.isJwtKidRevoked("kid-1")).toBe(true);
    expect(await logic.isJwtKidRevoked("kid-2")).toBe(false);

    // kid-1 的所有 Token 均被拒绝
    const ctx1A = createMockHttpContext({
      headers: { [DEFAULT_XLT_TOKEN_CONFIG.tokenName]: tokenKid1A },
    });
    const ctx1B = createMockHttpContext({
      headers: { [DEFAULT_XLT_TOKEN_CONFIG.tokenName]: tokenKid1B },
    });
    expect(await logic.isLogin(ctx1A)).toBe(false);
    expect(await logic.isLogin(ctx1B)).toBe(false);
    await expect(logic.checkLogin(ctx1A)).rejects.toThrow();
    expect(await logic.getLoginIdByToken(tokenKid1A)).toBeNull();
    expect(await logic.refreshToken(tokenKid1A)).toEqual({ ok: false, code: "TOKEN_INVALID" });
    expect(await logic.renewTimeout(tokenKid1A, 3600)).toBeNull();

    // kid-2 的 Token 不受影响
    const ctx2 = createMockHttpContext({
      headers: { [DEFAULT_XLT_TOKEN_CONFIG.tokenName]: tokenKid2 },
    });
    expect(await logic.isLogin(ctx2)).toBe(true);
    expect(await logic.getLoginIdByToken(tokenKid2)).toBe("u3");

    // 恢复 kid-1 后，原有效 Token 重新通过校验
    expect(await logic.restoreJwtKid("kid-1")).toBe(true);
    expect(await logic.restoreJwtKid("kid-1")).toBe(false);
    expect(await logic.isJwtKidRevoked("kid-1")).toBe(false);
    expect(await logic.isLogin(ctx1A)).toBe(true);
    expect(await logic.getLoginIdByToken(tokenKid1B)).toBe("u2");

    // 审计事件校验：包含 key.kid_revoked 与 key.kid_restored 且不含原始 Token
    expect(events).toContainEqual(
      expect.objectContaining({
        schemaVersion: 1,
        type: "key.kid_revoked",
        kid: "kid-1",
        action: "revoke",
        outcome: "success",
        revokeSource: "kid",
        reason: "KEY_COMPROMISED",
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        schemaVersion: 1,
        type: "key.kid_restored",
        kid: "kid-1",
        action: "restore",
        outcome: "success",
      }),
    );
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain(tokenKid1A);
    expect(serialized).not.toContain(tokenKid1B);
    expect(serialized).not.toContain(tokenKid2);
  });

  it("审计事件可区分按 token、按 family、按 kid 三种撤销来源", async () => {
    const store = new MemoryStore();
    const { strategy } = createMockJwtStrategy("kid-audit");
    const events: XltAuditEvent[] = [];

    const logic = new StpLogic(
      {
        ...DEFAULT_XLT_TOKEN_CONFIG,
        lifecycle: {
          expiration: { ttl: 3600 },
          refresh: { enabled: true, ttl: 7200 },
          revoke: { ttl: 7200 },
        },
      },
      store,
      strategy,
      { emit: (e) => events.push(e) },
    );

    const t1 = await logic.login("u1", { device: "web" });
    await logic.kickoutByToken(t1);

    const t2 = await logic.login("u2", { device: "web" });
    await logic.revoke(t2, "family");

    await logic.revokeJwtKid("kid-audit");

    expect(events).toContainEqual(
      expect.objectContaining({ type: "token.kicked_out", revokeSource: "token" }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({ type: "token.family_revoked", revokeSource: "family" }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({ type: "key.kid_revoked", revokeSource: "kid", kid: "kid-audit" }),
    );
  });

  it("StpUtil 正确代理 revokeJwtKid / restoreJwtKid / isJwtKidRevoked", async () => {
    const { strategy } = createMockJwtStrategy("kid-util");
    const logic = new StpLogic(DEFAULT_XLT_TOKEN_CONFIG, new MemoryStore(), strategy);
    setStpLogic(logic);

    await StpUtil.revokeJwtKid("kid-util", 60);
    expect(await StpUtil.isJwtKidRevoked("kid-util")).toBe(true);
    expect(await StpUtil.restoreJwtKid("kid-util")).toBe(true);
    expect(await StpUtil.isJwtKidRevoked("kid-util")).toBe(false);
  });
});
