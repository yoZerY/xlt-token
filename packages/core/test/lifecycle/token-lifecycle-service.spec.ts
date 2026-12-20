import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { DEFAULT_XLT_TOKEN_CONFIG } from "../../src/config/xlt-token-config.js";
import type { XltAuditEvent } from "../../src/events/xlt-audit-event.js";
import { createMockHttpContext } from "../../src/http/testing.js";
import type { TokenStrategy } from "../../src/token/token-strategy.interface.js";
import { createStpLogic } from "../helpers/setup-stp-logic.js";

const familyLifecycle = {
  expiration: { mode: "fixed" as const, ttl: "30m" as const },
  refresh: {
    enabled: true,
    ttl: "7d" as const,
    rotate: true,
    replayDetection: "family" as const,
  },
};

function createJwtLikeStrategy(): TokenStrategy<{ sub: string; jti: string }> {
  return {
    kind: "jwt",
    generateToken: (payload) =>
      `hdr.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.sig`,
    verifyToken: (token) => {
      const part = token.split(".")[1];
      if (!part) throw new Error("malformed token");
      return JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
    },
    createToken: (loginId) =>
      `hdr.${Buffer.from(JSON.stringify({ sub: loginId, jti: randomUUID() })).toString("base64url")}.sig`,
  };
}

const makeReq = (tokenName: string, token: string) =>
  createMockHttpContext({ headers: { [tokenName.toLowerCase()]: token } });

describe("TokenLifecycleService", () => {
  it("并发刷新只有一个成功且重放会撤销家族", async () => {
    const { logic, config } = createStpLogic({
      config: {
        ...DEFAULT_XLT_TOKEN_CONFIG,
        lifecycle: familyLifecycle as any,
      },
    });
    const token = await logic.login("u1", { device: "pc" });

    const [first, second] = await Promise.all([
      logic.refreshToken(token),
      logic.refreshToken(token),
    ]);

    const winners = [first, second].filter((result) => result.ok);
    const losers = [first, second].filter((result) => !result.ok);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    expect(losers[0]).toMatchObject({
      ok: false,
      code: "TOKEN_REPLAYED",
    });

    const winnerToken = winners[0]!.ok ? winners[0]!.accessToken : "";
    await expect(logic.isLogin(makeReq(config.tokenName, winnerToken))).resolves.toBe(false);
    await expect(logic.refreshToken(winnerToken)).resolves.toMatchObject({
      ok: false,
      code: "TOKEN_REVOKED",
    });
  });

  it("重复撤销同一 token family 返回成功且标记 alreadyRevoked", async () => {
    const { logic, config } = createStpLogic({
      config: {
        ...DEFAULT_XLT_TOKEN_CONFIG,
        lifecycle: familyLifecycle as any,
      },
    });
    const token = await logic.login("u1", { device: "pc" });

    await expect(logic.revoke(token, "family")).resolves.toEqual({
      ok: true,
      alreadyRevoked: false,
      scope: "family",
    });
    await expect(logic.revoke(token, "family")).resolves.toEqual({
      ok: true,
      alreadyRevoked: true,
      scope: "family",
    });
    await expect(logic.isLogin(makeReq(config.tokenName, token))).resolves.toBe(false);
  });

  it("UUID 模式：A 轮转到 B 后重放 A 会级联吊销 B 且脱敏审计事件不泄露原始 token", async () => {
    const events: XltAuditEvent[] = [];
    const { logic, config } = createStpLogic({
      config: {
        ...DEFAULT_XLT_TOKEN_CONFIG,
        lifecycle: familyLifecycle as any,
      },
      eventSink: { emit: (event) => events.push(event) },
    });

    const tokenA = await logic.login("u1", { device: "pc" });
    const rotated = await logic.refreshToken(tokenA);
    expect(rotated.ok).toBe(true);
    if (!rotated.ok) return;

    const tokenB = rotated.accessToken;
    expect(rotated.family.familyId).not.toBe(tokenA);
    expect(rotated.family.familyId).not.toBe(tokenB);
    expect(rotated.family.generation).toBe(1);
    await expect(logic.isLogin(makeReq(config.tokenName, tokenB))).resolves.toBe(true);

    // 重放旧 token A -> 触发全家族级联吊销
    const replayed = await logic.refreshToken(tokenA);
    expect(replayed).toEqual({ ok: false, code: "TOKEN_REPLAYED" });

    // 新一代 token B 也必须立即失效，无法继续访问或刷新
    await expect(logic.isLogin(makeReq(config.tokenName, tokenB))).resolves.toBe(false);
    await expect(logic.refreshToken(tokenB)).resolves.toEqual({
      ok: false,
      code: "TOKEN_REVOKED",
    });

    // 审计事件包含 token.family_revoked 且不泄露任何原始 token 或原始 familyId
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "token.family_revoked",
        loginId: "u1",
        device: "pc",
        reason: "REPLAY_DETECTED",
      }),
    );
    const serializedEvents = JSON.stringify(events);
    expect(serializedEvents).not.toContain(tokenA);
    expect(serializedEvents).not.toContain(tokenB);
    expect(serializedEvents).not.toContain(rotated.family.familyId);
  });

  it("JWT 模式：A 轮转到 B 后重放 A 会将 B 的 jti 加入黑名单并阻断访问与刷新", async () => {
    const events: XltAuditEvent[] = [];
    const { logic, config } = createStpLogic({
      config: {
        ...DEFAULT_XLT_TOKEN_CONFIG,
        lifecycle: familyLifecycle as any,
      },
      strategy: createJwtLikeStrategy(),
      eventSink: { emit: (event) => events.push(event) },
    });

    const tokenA = await logic.login("u1", { device: "app" });
    const rotated = await logic.refreshToken(tokenA);
    expect(rotated.ok).toBe(true);
    if (!rotated.ok) return;

    const tokenB = rotated.accessToken;
    expect(rotated.family.familyId).not.toBe(tokenA);
    await expect(logic.isLogin(makeReq(config.tokenName, tokenB))).resolves.toBe(true);

    // 重放旧 JWT A -> 触发全家族级联吊销
    const replayed = await logic.refreshToken(tokenA);
    expect(replayed).toEqual({ ok: false, code: "TOKEN_REPLAYED" });

    // 新一代 JWT B 已被写入黑名单，无法访问也无法继续刷新
    await expect(logic.isLogin(makeReq(config.tokenName, tokenB))).resolves.toBe(false);
    await expect(logic.refreshToken(tokenB)).resolves.toEqual({
      ok: false,
      code: "TOKEN_REVOKED",
    });

    expect(events).toContainEqual(
      expect.objectContaining({
        type: "token.family_revoked",
        loginId: "u1",
        device: "app",
      }),
    );
    const serializedEvents = JSON.stringify(events);
    expect(serializedEvents).not.toContain(tokenA);
    expect(serializedEvents).not.toContain(tokenB);
  });

  it("支持按 familyId 直接撤销整个家族并令活跃 token 失效", async () => {
    const { logic, config } = createStpLogic({
      config: {
        ...DEFAULT_XLT_TOKEN_CONFIG,
        lifecycle: familyLifecycle as any,
      },
    });

    const tokenA = await logic.login("u1", { device: "pc" });
    const rotated = await logic.refreshToken(tokenA);
    expect(rotated.ok).toBe(true);
    if (!rotated.ok) return;

    await expect(logic.revoke(rotated.family.familyId, "family")).resolves.toEqual({
      ok: true,
      alreadyRevoked: false,
      scope: "family",
    });
    await expect(logic.isLogin(makeReq(config.tokenName, rotated.accessToken))).resolves.toBe(
      false,
    );
  });

  it("被踢出的活跃 token 不可继续刷新", async () => {
    const { logic } = createStpLogic({
      config: {
        ...DEFAULT_XLT_TOKEN_CONFIG,
        lifecycle: familyLifecycle as any,
      },
    });

    const token = await logic.login("u1", { device: "pc" });
    await logic.kickout("u1", "pc");
    await expect(logic.refreshToken(token)).resolves.toEqual({
      ok: false,
      code: "TOKEN_INVALID",
    });
  });

  it("刷新 token 后保留原设备的 ip 字段且 isShare 复用登录不覆盖既有 familyId", async () => {
    const { logic } = createStpLogic({
      config: {
        ...DEFAULT_XLT_TOKEN_CONFIG,
        isConcurrent: true,
        isShare: true,
        lifecycle: familyLifecycle as any,
      },
    });

    const token1 = await logic.login("u1", { device: "pc", ip: "10.0.0.8" });
    const tokenReused = await logic.login("u1", { device: "pc", ip: "10.0.0.8" });
    expect(tokenReused).toBe(token1);

    const rotated = await logic.refreshToken(token1);
    expect(rotated.ok).toBe(true);
    if (!rotated.ok) return;

    const page = await logic.getSessionList("u1", { ip: "10.0.0.8" });
    expect(page.total).toBe(1);
    expect(page.items[0]?.ip).toBe("10.0.0.8");
  });
});
