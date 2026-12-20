# 开发任务：第二阶段 C 批 — Hono 边缘运行时适配器（`@xlt-token/hono`）与工程文档同步

A 批（JWT 动态密钥运维）与 B 批（PostgreSQL/MongoDB/Valkey Store + 在线索引优化）均已全量验收通过。本批完成第二阶段收官 **C 批：`@xlt-token/hono` 适配器与文档/门禁同步**。

请先阅读 `docs/guide/cookie-contract.md`、`docs/guide/multi-instance-contract.md`、`packages/fastify/` 与 `packages/express/` 的现有实现，确保风格、错误码、策略语义与包结构完全对齐。

## 核心需求清单
1. **新增 `packages/hono`（`@xlt-token/hono@2.5.0`）**
   - **包结构**：完整包含 `package.json`、`tsconfig.json`、`tsdown.config.ts`、`vitest.config.ts`、`README.md`、`src/`、`test/`。
   - **依赖约束**：`dependencies` 仅包含 `"@xlt-token/core": "^2.5.0"`；`peerDependencies` 声明 `"hono": "^4.0.0"`（并标记 `peerDependenciesMeta.hono.optional = true`）；使用结构化 `HonoContextLike` 接口保证零编译期强耦合且兼容真实 Hono v4 与 Node/Bun/Deno/Cloudflare Workers 边缘运行时；`devDependencies` 复用仓库已有版本（`@vitest/coverage-v8`、`tsdown`、`typescript`、`vitest`）。
   - **显式实例契约（`XltInstance`）**：强制接收显式 `XltInstance`，禁止依赖全局静态 `StpUtil`。
   - **严格遵守 Cookie 契约决策（`docs/guide/cookie-contract.md` §4）**：
     - 在中间件/工厂初始化阶段检测到 `instance.config.isReadCookie === true` 时立即抛错（非请求期），错误信息**必须**包含：
       - `Hono/Elysia adapter only supports Header and Query token sources.`
       - `Set isReadCookie: false and use Header or Query, or use the NestJS/Express/Fastify adapter for Cookie support.`
   - **核心导出与能力**：
     - `createHonoContext(c)`：适配 `@xlt-token/core` 的 `HttpContext`（支持 Header / Query 读取、状态读写与响应头设置，Cookie 固定返回 `null`）。
     - `xltHonoMiddleware(options)`：支持 `instance`、`defaultCheck`、`ignorePaths`（支持字符串、通配符或正则）、路由策略（登录、权限、角色、二级认证 Safe），校验通过后将 `stpLoginId` / `stpToken` 写入 Hono Context（`c.set("stpLoginId", ...)` / `c.set("stpToken", ...)`）。
     - 细粒度路由中间件：`xltHonoCheckLogin(instance)`、`xltHonoCheckPermission(instance, permissions, mode?)`、`xltHonoCheckRole(instance, roles, mode?)`、`xltHonoCheckSafe(instance, business?)`。
     - 错误处理：`mapXltErrorToHono(error)` 与 `createHonoErrorHandler()`（统一映射 `XltError` 稳定错误码与 401/403/400 状态码，返回 JSON 响应）。
   - **测试覆盖**：在 `packages/hono/test/` 编写完整单元测试与配置级测试，必须覆盖：
     - 初始化期检测 `isReadCookie: true` 抛出规范错误文案；
     - Header（含 Bearer 前缀）与 Query 鉴权；
     - 登录、权限（AND/OR + 通配符）、角色、二级认证 Safe 校验；
     - `ignorePaths` 放行与 `defaultCheck` 开关；
     - 多 `XltInstance` 隔离；
     - `mapXltErrorToHono` 与 `createHonoErrorHandler` 全错误码映射。
   - **文档**：编写 `packages/hono/README.md`，包含安装、快速上手、多实例用法与与 `cookie-contract.md` 一致的 Token 来源支持矩阵（Cookie 明确标 ❌）。

2. **工程门禁与根 `README.md` 同步**
   - 在 `scripts/check-package-boundaries.mjs`、`scripts/run-workspace-task.mjs`、`scripts/check-release-gates.mjs` 中补齐 `@xlt-token/hono`。
   - 更新根目录 `README.md` 的包结构表，同步补齐第二阶段新增的 4 个子包（`@xlt-token/store-postgresql`、`@xlt-token/store-mongodb`、`@xlt-token/store-valkey`、`@xlt-token/hono`）。

## 约束与交接
- 所有包版本统一为 `2.5.0`，遵守包边界与安全不变量，不要执行 `git commit` 或 `git push`。
- 写完代码、测试与文档后直接做静态自检（不必在沙箱强行跑 `pnpm`），将改动文件清单与核心设计写入任务目录 `result.md`，全部完成后最后一行单独写 `DONE`。宿主机上的 workspace 链接、全量验收与 Code Review 由我立刻接手执行。