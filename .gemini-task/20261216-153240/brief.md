# 开发任务：第一阶段（v2.5.x 核心可靠性加固与技术债清理）

基于你刚才的调研报告，请直接在当前项目目录完成以下 4 项开发与重构任务，并补齐单元测试与全量校验：

## 任务清单
1. **补全 Token Family 真正的全家族级联吊销**
   - 引入独立的 `familyId`（如随机 ID，而非复用初始 token）作为家族主键，维护当前活跃代际 / 活跃 token（及必要映射）以便在 `replayDetection: "family"` 下发生并发重放或旧 token 重放时，不仅标记家族状态为 `revoked`，还能级联撤销已成功轮转出的新一代 token（UUID 模式清理或标记 tokenKey 失效，JWT 模式写入对应 `jti` 黑名单），确保整个家族的所有新旧 token 立即失效。
   - 保持 `RefreshResult`、`TokenFamilyState`、`XltAuditEvent` 等既有公开类型、配置和脱敏边界完全向后兼容（审计事件绝不泄露原始 token）。
   - 补充覆盖 UUID 与 JWT 两种模式下“A 轮转到 B，再重放 A -> B 也被级联吊销且无法继续访问或刷新”的单元测试。

2. **消除并发与异步隐患**
   - 为 `stp-logic.ts`（`_addToSessionList` / `_removeFromSessionList`）和 `packages/core/src/session/xlt-session.ts`（`mutate`）中的三处无上限 CAS `for (;;)` 自旋循环增加最大重试次数与退避机制（重试耗尽时抛出明确错误，而不是死循环/活锁），并补充对应单元测试。
   - 修复多处调用 `writeOfflineRecord` 时未 `await` 且未捕获异常的悬空 Promise 问题（统一安全 await 或妥善处理失败，避免未处理 Promise 拒绝或短生命周期运行时丢记录）。
   - 清理 `stp-logic.ts` 中未使用的私有死代码方法 `replaced(loginId, device)`。

3. **拆分 43KB 的 `StpLogic`**
   - 按职责清晰拆分为内部协作者模块（例如：会话管理/多端控制、Token Family 生命周期、临时 Token、二级认证 Safe、在线统计与分页检索、Token 策略存储操作收敛等），显著降低单文件复杂度并收敛 UUID 与 JWT 的重复双分支逻辑。
   - `StpLogic` 作为门面类保留全部既有公开方法签名、语义、导出路径与向后兼容性；遵循 `@xlt-token/core` 的包边界与安全不变量约束。

4. **同步工程文档与脚本**
   - 更新根目录 `README.md` 的包结构表，补全全部 9 个子包（包括 `@xlt-token/fastify`、`@xlt-token/observability`、`@xlt-token/inspector`、`@xlt-token/store-contract`）。
   - 在 `scripts/run-workspace-task.mjs` 的 `sortKey` 拓扑表中显式补齐 `fastify`、`observability`、`inspector`（以及如有遗漏的其他子包）。

## 约束与边界
- 保持 v2.x 非破坏性兼容，不修改无关功能文件。
- 不要执行 `git commit` 或 `git push`，将改动保留在工作区供我做 Code Review。
- 严格遵守仓库的安全不变量与包边界规范。

## 验收标准
完成后请在本机实际运行并验证以下检查，全部通过后再交付：
1. `pnpm run format:check`（或先 `pnpm run format` 再检查）
2. `pnpm run lint`
3. `pnpm run typecheck`
4. `pnpm run check:boundaries`
5. `pnpm run check:security`
6. 工作区单元测试与 E2E 测试（含你新增的测试用例）

## 交接约定
将本次改动文件清单、核心设计说明、新增测试说明与上述全部命令的真实执行结果写入任务目录的 `result.md`，全部完成后在最后一行单独写 `DONE`。