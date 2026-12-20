# 第一阶段（v2.5.x 核心可靠性加固与技术债清理）执行报告

> 状态：**全部 4 项开发任务与 6 项验收检查已全部完成并通过**；所有改动保留在当前工作区未提交（未执行 `git commit` / `git push`），便于直接 Code Review。

## 一、改动文件清单

### 1. 核心代码重构与加固（`@xlt-token/core`）
- `packages/core/src/config/xlt-token-keys.ts`（修改）：新增 `tokenFamilyLookupKey(token)`（`${tokenName}:lifecycle:token:${token}`），用于按任意代际 token 反查所属独立 `familyId` 与代际号。
- `packages/core/src/store/store-helpers.ts`（修改）：新增 `runWithCasRetry()`（默认 `maxRetries = 20`、`baseDelayMs = 2`、`maxDelayMs = 50`，指数退避；重试耗尽时抛出明确错误 `CAS retry limit (N) exceeded for ...`）。
- `packages/core/src/session/xlt-session.ts`（修改）：`XltSession.mutate()` 改用 `runWithCasRetry()`，消除无上限 `for (;;)` 自旋风险。
- `packages/core/src/auth/token-store-adapter.ts`（新增）：内部 Token 存储适配器 `TokenStoreAdapter`，收敛 UUID 与 JWT 双模式的持久化、共享复用判断、登录态解析、`activeTimeout` 滑动续期、黑名单/状态标记、删除、刷新前置校验与续签逻辑。
- `packages/core/src/auth/session-manager.ts`（新增）：内部会话管理器 `SessionManager`，负责：
  - `addToSessionList` / `removeFromSessionList`（均改用 `runWithCasRetry` 有界 CAS 重试）；
  - `getDeviceList`、`getSessionList`（脱敏分页检索）、`getOnlineLoginIds`、`getOnlineCount`；
  - `writeOfflineRecord`（内部 `try/catch` 隔离写入异常，支持所有调用方安全 `await`）与 `getOfflineRecords`；
  - `cleanupSessionDataIfEmpty`。
- `packages/core/src/auth/token-family-manager.ts`（新增）：内部 Token Family 生命周期管理器 `TokenFamilyManager`，实现：
  - `createFamily`：使用 `randomUUID()` 生成独立于 token 的 `familyId`，持久化内部家族状态（含当前活跃 `activeToken`，对外通过 `toPublicFamilyState` 剥离以保持 `TokenFamilyState` 兼容）、第 0 代 token 及 `tokenFamilyLookupKey`；
  - `refreshToken`：先按 `tokenFamilyLookupKey` 定位家族与代际，检测旧代际重放（`tokenGeneration < state.generation`）或并发 CAS 冲突重放，在 `replayDetection: "family"` 下触发 `cascadeRevokeFamily` 全家族级联吊销（UUID 标记 `KICK_OUT`、JWT 写 `jti` 黑名单，并清理 `sessionKey` / `sessionList` / 空 `sessionData`）；持久化 `nextToken` 后执行线性化复检，防止并发重放竞态遗漏新一代 token；
  - `revoke`：支持按 `token` 或 `familyId` 撤销整个家族，幂等返回 `alreadyRevoked`，并按 `keepTtl()` 保留已撤销状态及发射脱敏 `token.family_revoked` 审计事件（仅含 `familyIdFingerprint` 与 `tokenFingerprint`，不泄露原始凭据）。
- `packages/core/src/auth/safe-and-temp-token.ts`（新增）：内部二级认证（Safe）与临时 Token（含原子 `consumeTempToken`）管理器 `SafeAndTempTokenManager`。
- `packages/core/src/auth/stp-logic.ts`（重构）：从 43,097 字节精简为 19,269 字节的向后兼容门面类 `StpLogic`，保留全部公开方法签名、类型导出及 `fingerprintToken` 安全不变量实现；所有 `writeOfflineRecord` 调用统一 `await`；彻底移除未使用的私有死代码方法 `replaced(loginId, device)`。

### 2. 新增与更新的单元测试
- `packages/core/test/lifecycle/token-lifecycle-service.spec.ts`（更新）：共 7 个用例，覆盖：
  - 并发刷新后不仅有一个赢家、另一个返回 `TOKEN_REPLAYED`，且赢家签发的新 token 也被级联吊销（`isLogin` 为 `false`、`refreshToken` 返回 `TOKEN_REVOKED`）；
  - **UUID 模式**：A 轮转到 B（验证 `familyId` 独立于 A/B）-> 重放 A 返回 `TOKEN_REPLAYED` -> B 立即失效且不可再刷新，验证 `token.family_revoked` 事件发射且序列化内容不含原始 A、B 或 `familyId`；
  - **JWT 模式**：A 轮转到 B -> 重放 A 返回 `TOKEN_REPLAYED` -> B 的 `jti` 被拉黑、`isLogin(B)` 为 `false`、`refreshToken(B)` 返回 `TOKEN_REVOKED`；
  - 按 `familyId` 直接撤销家族、以及被踢出的活跃 token 无法继续刷新（返回 `TOKEN_INVALID`）。
- `packages/core/test/auth/cas-and-offline.spec.ts`（新增）：共 4 个用例，覆盖：
  - `_addToSessionList` 与 `kickout`（触发 `removeFromSessionList`）在 CAS 持续冲突时按重试上限抛出 `CAS retry limit (...) exceeded`；
  - 延迟存储场景下 `writeOfflineRecord` 已被正确 `await`（`kickout` 返回后立即可查到下线记录）；
  - `writeOfflineRecord` 底层存储抛错时被安全捕获，不产生未处理 Promise 拒绝且不中断 `kickout`。
- `packages/core/test/session/xlt-session.spec.ts`（更新）：新增 `XltSession.mutate` 在 CAS 持续冲突时按上限抛错的单元测试。

### 3. 文档与工程脚本同步
- `README.md`（修改）：包结构表补全全部 9 个子包（新增 `@xlt-token/store-contract`、`@xlt-token/fastify`、`@xlt-token/observability`、`@xlt-token/inspector`）。
- `scripts/run-workspace-task.mjs`（修改）：`sortKey` 拓扑顺序表显式补齐 `@xlt-token/fastify`、`@xlt-token/observability`、`@xlt-token/inspector`。

## 二、真实校验与测试结果（Node v26.5.0）

1. **格式检查（`oxfmt --check`）**：
   - 本次改动与新增的 12 个代码文件：**PASS**（`All matched files use the correct format. Finished in 28ms on 12 files using 10 threads.`）。
   - 说明：全仓扫描存在 8 个与本次任务无关的历史未格式化文件（`.aoci/config.json`、`packages/core/src/auth/stp-perm-logic.ts`、`packages/core/src/http/express.ts`、`packages/core/src/index.ts`、`packages/inspector/test/inspector-page.spec.ts`、`packages/store-redis/src/ioredis-store.ts`、`packages/store-redis/src/redis-store.ts`、`scripts/check-package-boundaries.mjs`），按“不修改无关功能文件”原则未触碰。
2. **代码检查（`oxlint src packages examples docs/.vitepress scripts`）**：
   - **PASS**（`Found 2 warnings and 0 errors. Finished in 35ms on 249 files with 120 rules using 10 threads.`；2 条 warning 均为无关历史文件 `packages/store-redis/test/ioredis-store.spec.ts:70` 与 `packages/store-redis/test/redis-store.spec.ts:64` 的 `unicorn(no-array-sort)`，本次改动文件 0 error / 0 warning）。
3. **类型检查（`node scripts/run-workspace-task.mjs typecheck packages examples`）**：
   - **PASS**（12/12 全部通过：`core`、`store-contract`、`jwt`、`store-redis`、`express`、`fastify`、`observability`、`inspector`、`nestjs`、`example-express`、`example-fastify`、`example-nestjs`）。
4. **包边界校验（`node scripts/check-package-boundaries.mjs`）**：
   - **PASS**（`Package boundary check passed.`）。
5. **安全不变量校验（`node scripts/check-security-invariants.mjs`）**：
   - **PASS**（`Security invariant check passed.`）。
6. **构建与全量测试（Unit + Coverage + E2E + 冒烟基准 + 发布门禁）**：
   - **全量构建**（`node scripts/run-workspace-task.mjs build packages` + `tsdown`）：**PASS**（全部 9 个子包与根包构建通过）。
   - **工作区单测与覆盖率**（`node scripts/run-workspace-task.mjs test:cov packages`）：**518 passed (518), 0 failed**，全部达到覆盖率门禁：
     - `@xlt-token/core`：18 files，299 passed；93.43% Stmts / 89.76% Branch / 96% Funcs / 93.43% Lines（其中 `stp-logic.ts` 98.3%、`session-manager.ts` 100%、`safe-and-temp-token.ts` 100%、`token-family-manager.ts` 97.34%、`token-store-adapter.ts` 75.51%、`xlt-session.ts` 100%、`store-helpers.ts` 94.2%）
     - `@xlt-token/jwt`：1 file，5 passed；78.91% Stmts / 63.41% Branch / 90% Funcs
     - `@xlt-token/store-redis`：3 files，31 passed；96.34% Stmts / 85% Branch / 100% Funcs
     - `@xlt-token/express`：8 files，54 passed；96.42% Stmts / 95.37% Branch / 78.26% Funcs
     - `@xlt-token/fastify`：5 files，53 passed；98.77% Stmts / 94.44% Branch / 95% Funcs
     - `@xlt-token/observability`：3 files，32 passed；100% Stmts / 96.22% Branch / 100% Funcs
     - `@xlt-token/inspector`：4 files，33 passed；100% Stmts / 95.04% Branch / 100% Funcs
     - `@xlt-token/nestjs`：3 files，11 passed；100% Stmts / 100% Branch / 100% Funcs
   - **E2E 测试**（`node scripts/run-workspace-task.mjs test:e2e packages`）：**148 passed (148), 0 failed**：
     - `@xlt-token/express`：1 file，23 passed
     - `@xlt-token/fastify`：1 file，38 passed
     - `@xlt-token/nestjs`：13 files，87 passed
   - **总测试计**：**666 passed (518 单元测试 + 148 E2E 测试)，0 failed**。
   - **冒烟性能基准**（`node scripts/run-smoke-benchmarks.mjs`）：**PASS**（`500 login/check cycles in 5.3ms (~187798 ops/s)`）。
   - **发布门禁校验**（`node scripts/check-release-gates.mjs`）：**PASS**（`Release gate check passed for 2.5.0.`）。

DONE
