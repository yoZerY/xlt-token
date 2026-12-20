# 开发任务：第二阶段 A 批 — JWT 动态密钥运维（JWKS、按 kid 撤销、轮换监控与密钥审计）

第一阶段改动我已完成 Code Review、微调并全量验收通过。现在推进第二阶段，拆为 A/B/C 三批。本批只做 **A 批：JWT 动态密钥运维**，严格参考仓库内 `docs/archive/17-v2.5-prd.md` 第 7.2 节 R1.1–R5.2 与第 7.3 节技术约束。

## 核心需求清单
1. **JWKS KeySource 抽象与动态公钥装载（`@xlt-token/jwt`）**
   - 定义 `JwtKeySource` 接口与 `createJwksKeySource(options)`：
     - 零第三方 JOSE 依赖：使用全局 `fetch`（支持注入自定义 `fetch` 便于测试）拉取 JWKS，使用 `node:crypto` 的 `createPublicKey({ key: jwk, format: "jwk" })` 导入公钥。
     - 仅允许非对称算法白名单（`RS256/384/512`、`ES256/384/512`），严格拒绝 `kty: "oct"`、`HS*` 或未知算法（装载期抛错/拒绝进入缓存）。
     - 按 `kid` 建立内存缓存索引，支持 `cacheTtlSeconds`、可选 `refreshIntervalSeconds`（定时器务必 `.unref?.()` 防止阻塞进程退出）以及 `dispose()` 清理方法。
     - 缓存 miss（未知 `kid`）触发一次受控刷新，并发 miss 必须**单飞合并**（只发一次网络请求），并有最小刷新间隔/防风暴保护。
     - 密钥轮换与故障降级：支持移除 `kid` 的可配置宽限期 `removedKeyGraceSeconds`、端点不可用时的 `staleIfErrorSeconds`（首次获取失败默认 fail-closed）、可轮询健康状态 `getHealth()`（含 `status`、`lastRefreshAt`、`lastError`、`keyCount` 等）。
2. **`JwtStrategy` 接入 KeySource 与异步/同步兼容（`@xlt-token/jwt` & `@xlt-token/core`）**
   - 保持既有静态 `createJwtStrategyConfig({ activeKid, keys })` 零破坏性兼容（`verifyToken` 同步方法与所有既有测试零改动通过）。
   - 支持在配置中传入 `keySource`（可与静态 `keys` 并存，静态 `keys` 优先于 `keySource`），并提供异步验证入口（如 `verifyTokenAsync(token)`，若 `TokenStrategy` 接口新增可选 `verifyTokenAsync?: (token: string) => Promise<TPayload>`，由 `TokenStoreAdapter` 优先调用，同步 `verifyToken` 仍可用于静态密钥或缓存命中场景）。
3. **按 `kid` 紧急撤销与恢复（`@xlt-token/core`）**
   - 在 `XltTokenKeys` 新增独立键空间 `jwtKidRevokedKey(kid)`（如 `${tokenName}:jwt-kid-revoked:${kid}`），不与 `jwt-blacklist` 和 `lifecycle` 冲突。
   - 在 `StpLogic`（及 `StpUtil` 如适用）暴露 `revokeJwtKid(kid, timeout?)`、`restoreJwtKid(kid)`、`isJwtKidRevoked(kid)`。
   - 在 JWT 解析与刷新前置校验流程中检查 `header.kid`（或解析结果）是否被撤销，已撤销的 `kid` 全部拒绝（返回 `TOKEN_REVOKED` / `NotLoginType.KICK_OUT` 或合理既有错误语义，不破坏现有单测）。
4. **脱敏审计事件扩展（`@xlt-token/core` & `@xlt-token/jwt`）**
   - 在 `XltAuditEventType` 与 `XltAuditEvent` 中扩展密钥运维事件（如 `key.jwks_refreshed`、`key.jwks_refresh_failed`、`key.kid_revoked`、`key.kid_restored`、`key.used`），严格遵守 `scripts/check-security-invariants.mjs` 红线（绝不包含任何禁止字段名、原始 Token、密钥材料或 JWKS 原文）。
   - `key.used` 密钥使用审计默认关闭，支持配置开关与采样率 `sampleRate`，避免每请求事件风暴。
5. **单元测试与导出**
   - 在 `@xlt-token/jwt` 与 `@xlt-token/core` 补齐完整单元测试：真实 `node:crypto` 生成的 RSA/EC 密钥对 JWK 验签、单飞并发 miss、恶意 `oct`/`HS256` 拒绝、轮换宽限期、故障注入（启动期 fail-closed / 运行期 stale 窗口 / 恢复）、按 `kid` 撤销与恢复、脱敏审计事件校验。
   - 更新包导出（`packages/jwt/src/index.ts`、`packages/core/src/index.ts`）。

## 约束与交接
- 严格遵守包边界（`@xlt-token/jwt` 仅依赖 `@xlt-token/core`）与安全不变量。
- 不要执行 `git commit` 或 `git push`。
- 你的沙箱无法执行本机 `node/pnpm`，写完代码和测试后请直接做静态自检，然后把完整改动清单与设计要点写入任务目录 `result.md`，最后一行单独写 `DONE`。宿主机上的 `pnpm` 全量测试、类型检查与 Code Review 由我立即接手执行。