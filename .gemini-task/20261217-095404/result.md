# 第二阶段 A 批 — JWT 动态密钥运维执行记录

## 改动文件清单

### `@xlt-token/core`
1. `packages/core/src/events/xlt-audit-event.ts`（修改）：扩展 `XltAuditEventType`（新增 `key.jwks_refreshed`、`key.jwks_refresh_failed`、`key.jwks_key_removed`、`key.kid_revoked`、`key.kid_restored`、`key.used`），新增 `XltAuditOutcome`、`XltRevokeSource` 与脱敏运维字段（`kid`、`algorithm`、`action`、`outcome`、`revokeSource`、`keyCount`、`addedKids`、`removedKids`、`source`）。
2. `packages/core/src/config/xlt-token-keys.ts`（修改）：新增独立键空间 `jwtKidRevokedKey(kid)`（`${tokenName}:jwt-kid-revoked:${kid}`），与 `jwt-blacklist` 和 `lifecycle` 完全隔离。
3. `packages/core/src/token/token-strategy.interface.ts`（修改）：新增可选方法 `verifyTokenAsync?: (token: string) => Promise<T>` 与 `extractKid?: (token: string) => string | undefined`。
4. `packages/core/src/auth/token-store-adapter.ts`（修改）：在 JWT 解析、登录 ID 查询、刷新前置校验、复用检查与续期链路中优先调用 `verifyTokenAsync`，并在校验前置检查 `kid` 撤销状态。
5. `packages/core/src/auth/token-family-manager.ts`（修改）：在 `token.family_revoked` 审计事件补充 `revokeSource: "family"`。
6. `packages/core/src/auth/stp-logic.ts`（修改）：新增 `revokeJwtKid(kid, timeout?, reason?)`、`restoreJwtKid(kid, reason?)`、`isJwtKidRevoked(kid)`，发射 `key.kid_revoked` / `key.kid_restored` 审计事件，并在 `logout` / `kickoutByToken` 补充 `revokeSource: "token"`。
7. `packages/core/src/auth/stp-util.ts`（修改）：静态代理 `revokeJwtKid`、`restoreJwtKid`、`isJwtKidRevoked`。
8. `packages/core/src/index.ts`（修改）：导出 `XltAuditOutcome`、`XltRevokeSource`。
9. `packages/core/test/auth/jwt-kid-revocation.spec.ts`（新增）：按 `kid` 撤销/恢复全链路、`verifyTokenAsync` 优先调用、`StpUtil` 代理、键空间隔离与三类撤销来源审计单测。

### `@xlt-token/jwt`
10. `packages/jwt/src/jwks-key-source.ts`（新增）：实现 `JwtKeySource` / `JwksKeySource` 抽象与 `createJwksKeySource(options)`。
11. `packages/jwt/src/jwt-config.ts`（修改）：保持 `createJwtStrategyConfig({ activeKid, keys })` 零破坏性兼容；新增 `keySource`、`eventSink`、`keyUsageAudit` 配置及校验。
12. `packages/jwt/src/jwt-strategy.ts`（修改）：实现 `verifyTokenAsync` 与 `extractKid`，保持 `verifyToken` 同步兼容（静态 `keys` 优先于 `keySource`），新增默认关闭、支持 `sampleRate` 的 `key.used` 密钥使用审计。
13. `packages/jwt/src/index.ts`（修改）：导出 `createJwksKeySource` 与全部新增类型。
14. `packages/jwt/test/jwks-key-source.spec.ts`（新增）：真实 `node:crypto` RSA/EC 密钥对 JWK 验签、缓存命中与 TTL 刷新、静态优先、恶意 `oct`/`HS256`/未知算法/曲线不匹配拒绝、单飞并发 miss 与防风暴、轮换宽限期与审计、冷启动 fail-closed / 运行期 stale 降级 / 恢复、`key.used` 采样审计与后台定时器 `dispose()` 单测。

## 核心设计摘要
- **零第三方 JOSE 依赖**：`createJwksKeySource` 使用全局 `fetch`（可注入自定义 `fetch`）+ `node:crypto` `createPublicKey({ key: jwk, format: "jwk" })`；严格白名单 `RS256/384/512`、`ES256/384/512`，装载期拒绝 `kty: "oct"`、`HS*` 及不匹配曲线。
- **单飞与防风暴**：缓存 miss 与冷启动/TTL 过期刷新共享 `inFlightRefresh` Promise，并发请求仅发一次网络拉取；miss 刷新受 `minRefreshIntervalSeconds` 限制。
- **轮换与故障边界**：移除的 `kid` 进入 `graceKeys`（`removedKeyGraceSeconds`）；冷启动失败默认 fail-closed，运行期刷新失败在 `staleIfErrorSeconds` 窗口内降级放行并置健康状态为 `degraded`，超窗后 fail-closed 并置 `unhealthy`，恢复后回到 `healthy`；后台定时刷新调用 `timer.unref?.()` 并提供 `dispose()`。
- **安全不变量与脱敏**：`XltAuditEvent` 未引入任何禁止字段；审计事件不含原始 Token、密钥材料或 JWKS 原文，JWKS `source` 自动剥离 URL query 与凭据；`fingerprintToken` 与 `xlt-token-config.ts` 未改动；`@xlt-token/jwt` 包依赖边界未变化。

## 静态自检
- 核对 `scripts/check-security-invariants.mjs` 全部 3 条红线（禁止字段、`fingerprintToken` 签名、`xlt-token-config.ts` 约束）：全部满足。
- 核对 ESM `NodeNext` 相对路径 `.js` 后缀、无 DOM 专用类型依赖、无循环运行时导入：全部满足。
- 未触碰与本批无关的文件，未执行 `git commit` / `git push`。

DONE
