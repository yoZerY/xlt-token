# 任务完成报告：第二阶段 C 批 — `@xlt-token/hono` 与工程文档/门禁同步

## 1. 改动文件清单

### 新增子包 `packages/hono`（`@xlt-token/hono@2.5.0`）
- `packages/hono/package.json`：版本 `2.5.0`，`dependencies` 仅含 `@xlt-token/core: ^2.5.0`，`peerDependencies` 声明 `hono: ^4.0.0` 且 `peerDependenciesMeta.hono.optional = true`，`devDependencies` 复用仓库现有版本。
- `packages/hono/tsconfig.json`：ES2020 + NodeNext 严格类型配置。
- `packages/hono/tsdown.config.ts`：双模块（ESM/CJS + DTS）构建，`platform: "neutral"` 保证边缘运行时零 Node 内置依赖。
- `packages/hono/vitest.config.ts`：Vitest 单元测试与 v8 覆盖率阈值配置。
- `packages/hono/LICENSE`：MIT 协议。
- `packages/hono/README.md`：包含安装、快速上手、多实例隔离用法与与 `cookie-contract.md` 对齐的 Token 来源支持矩阵（Cookie 明确标 ❌）。
- `packages/hono/src/types.ts`：结构化 `HonoContextLike` / `HonoRequestLike`、`XltHonoVariables`、`XltHonoMiddlewareOptions` 与路由策略类型（零编译期框架强耦合，且 `HonoErrorStatusCode` 字面量联合类型兼容 Hono v4 `ContentfulStatusCode`）。
- `packages/hono/src/assert-instance.ts`：显式 `XltInstance` 与 Cookie 契约初始化期校验，检测到 `isReadCookie === true` 时立即抛出 `XltError(CONFIG_INVALID, 400)`，包含规范要求的完整边界说明与修复建议文案。
- `packages/hono/src/context.ts`：`createHonoContext(c)` 适配 `@xlt-token/core` 的 `HttpContext`（支持 Header / Query、`WeakMap` 同请求共享 `state`、`setHeader`，`cookies.get` 固定返回 `null`，`setCookie` 立即抛错）。
- `packages/hono/src/map-xlt-error.ts`：`mapXltErrorToHono(error)` 与 `createHonoErrorHandler(options?)`，统一映射 `NotLoginException`（401）、`NotPermissionException`/`NotRoleException`/`NotSafeException`（403）及其他 `XltError`（如 `CONFIG_INVALID` -> 400）。
- `packages/hono/src/resolve-auth-meta.ts`：`ignorePaths`（前缀、通配符 `*`/`**`、正则、函数）与路由 `policies` 解析、合并及 `shouldCheckLogin`。
- `packages/hono/src/run-auth.ts`：`runHonoAuth` 鉴权编排与 `syncHonoAuthState`（写入 `c.set("stpLoginId", ...)` / `c.set("stpToken", ...)` / `c.set("stpSession", ...)`）。
- `packages/hono/src/middleware.ts`：`xltHonoMiddleware` 及细粒度中间件 `xltHonoCheckLogin`、`xltHonoCheckPermission`、`xltHonoCheckRole`、`xltHonoCheckSafe`（全部在初始化阶段校验 `XltInstance` 与 Cookie 契约）。
- `packages/hono/src/index.ts`：统一导出全部运行时 API、类型与 `@xlt-token/core` 常用构造器。

### 测试文件（`packages/hono/test/`）
- `packages/hono/test/helpers/mock-hono-context.ts`：结构化 `HonoContextLike` 测试 Mock。
- `packages/hono/test/context.spec.ts`：Header/Query 读取、Cookie 固定返回 `null` 与 `setCookie` 拒止、`setHeader`、`state` 引用一致性、`raw()` 测试。
- `packages/hono/test/config-contract.spec.ts`：配置级测试——验证 `isReadCookie: true` 在所有 5 个中间件工厂初始化期立即抛错并包含规范文案，以及缺失 `XltInstance` 时的初始化期拒止。
- `packages/hono/test/map-xlt-error.spec.ts`：覆盖全部 `NotLoginType` 错误码、`PERMISSION_DENIED`、`ROLE_DENIED`、`SAFE_REQUIRED`、`CONFIG_INVALID`（400）及 `createHonoErrorHandler` 默认/自定义兜底。
- `packages/hono/test/middleware.spec.ts`：覆盖 Header（含 Bearer 前缀）与 Query 鉴权、`ignorePaths`（前缀/通配符/正则/函数）、`defaultCheck` 开关、登录/权限（AND/OR + 通配符）/角色/二级认证 Safe 校验、细粒度中间件、`propagateAuthErrors` 与多 `XltInstance` 隔离。

### 工程门禁与根文档同步
- `scripts/check-package-boundaries.mjs`：补齐 `@xlt-token/hono` 边界规则（仅允许 `@xlt-token/core` 与自身）。
- `scripts/run-workspace-task.mjs`：在包拓扑顺序中补齐 `@xlt-token/hono`。
- `scripts/check-release-gates.mjs`：在 `manifestPaths` 中补齐 `packages/hono/package.json`。
- `README.md`：包结构表补齐第二阶段新增的 4 个子包（`@xlt-token/store-postgresql`、`@xlt-token/store-mongodb`、`@xlt-token/store-valkey`、`@xlt-token/hono`）。

## 2. 静态自检结论
- 已核对 `packages/hono/src/` 全部相对导入使用 `.js` 后缀，零 `StpUtil` / 全局单例依赖，零 Node.js 内置模块依赖，零 `hono` 编译期强依赖。
- 已核对 `NotLoginException`（`details.type`）、`NotPermissionException`（`details.permission`）、`NotRoleException`（`details.role`）、`NotSafeException`（`details.business`）构造签名与断言一致。
- 已核对 `packages/hono/package.json` 版本号与全部内部依赖均为 `2.5.0` / `^2.5.0`。
- 未执行 `git commit` 或 `git push`；沙箱内无 `node`/`pnpm`，宿主机可直接执行 `pnpm install`、全量构建、测试与门禁检查。

DONE
