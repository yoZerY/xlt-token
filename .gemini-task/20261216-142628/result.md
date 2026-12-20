# xlt-token 项目深度调研报告

> 调研对象：`/Volumes/weipengcheng/个人项目/01-活跃项目/tva/xlt-token`
> 调研方式：基于真实源码、配置、工程脚本及工作流文件的只读调研

---

## 1. 项目定位与核心能力

### 1.1 项目定位与解决的问题
- **核心定位**：`xlt-token`（当前版本 `2.5.0`，MIT 协议，作者 `xltorg`）是一个灵感来源于 Java 生态 **Sa-Token** 的 **TypeScript / Node.js 框架无关 Token 认证与鉴权库**（`package.json`、`README.md`）。
- **解决的痛点**：
  1. **有状态鉴权与即时吊销**：传统无状态 JWT 难以实现踢人下线、顶号、多端会话控制与强制失效；`xlt-token` 将“Token 载体策略（UUID / 有状态 JWT）”与“原子化 Store 会话/黑名单存储”结合，统一提供即时生效的会话控制。
  2. **跨框架复用与零业务侵入**：将核心鉴权语义下沉至零框架依赖的 `@xlt-token/core`，上层按需接入 NestJS、Express、Fastify，业务侧仅通过 `StpInterface` 注入权限/角色数据或继承守卫钩子，不耦合业务模型。
  3. **多实例与生产级运维**：从 v2.3 起提供显式隔离实例 `XltInstance`（避免全局单例 `StpUtil` 串域），并配套原子 Store 契约、Token Family 轮转与重放检测、脱敏审计事件、OpenTelemetry 可观测性导出及开箱即用的 Web 监控台（Inspector）。

### 1.2 目标场景
- **多端并发/互踢会话系统**：PC / App / 小程序等按 `device` 维度管理会话，支持同端共享/顶号、跨端共存/互斥及下线原因追溯（`KICK_OUT` / `BE_REPLACED`）。
- **中后台与微服务 RBAC 鉴权**：支持通配符权限（如 `user:*`）、`AND` / `OR` 组合校验及可选权限缓存。
- **高敏业务二次确认**：支付、删库等敏感操作通过 Safe 二级认证时间窗口保护。
- **一次性凭证与安全刷新**：并发安全的临时 Token 原子消费（邮箱验证/邀请/重置密码）以及具备重放检测与 Family 撤销能力的 Refresh Token 轮转。
- **多认证域服务**：同一进程内同时维护用户端与管理端等隔离认证域（`createXltInstance()`）。

### 1.3 当前版本与主要特性（v2.5.0）
基于 `package.json`、`CHANGELOG.md` 与 `packages/core/src/index.ts`：
- **Token 全生命周期**：`login`（支持 `timeout` / `device` / `token` / `ip`）、`logout`、`logoutByLoginId`、`logoutByDevice`、`logoutByDevices`、`logoutByLoginIds`、`kickout`、`kickoutByDevices`、`kickoutByLoginIds`、`renewTimeout`、`refreshToken`、`getLoginIdByToken`。
- **多策略与密钥轮换**：内置 `UuidStrategy`（`uuid` / `simple-uuid` / `random-32`）；独立包 `@xlt-token/jwt` 提供基于 `kid` 密钥环与算法白名单的有状态 JWT 策略（支持 `jti` 黑名单与密钥平滑轮换）。
- **可读时长输入**：支持 `DurationInput`（数字秒数或 `'30m'` / `'1.5h'` / `'7d'` 等字符串，由 `packages/core/src/time/duration.ts` 归一化）。
- **会话与分页检索（v2.5 新增）**：`XltSession` 承载登录期扩展数据；`getSessionList(loginId, options?)` 支持按设备、IP、时间范围过滤与分页（`pageSize` 上限 100），输出脱敏 `SessionInfo`（仅含 `tokenFingerprint`）。
- **二级认证与临时 Token**：`openSafe` / `checkSafe` / `closeSafe`；`createTempToken` / `parseTempToken` / `deleteTempToken` / 原子 `consumeTempToken`。
- **权限与角色引擎**：`StpPermLogic` + `matchPermission` 通配符匹配，支持 `permCacheTimeout` 缓存。
- **审计、可观测与监控台**：脱敏 `XltEventSink` 审计事件、`@xlt-token/observability`（结构化日志 + 多 Sink 隔离组合 + OpenTelemetry 桥接）与 `@xlt-token/inspector`（单文件零构建 Web 监控台）。

---

## 2. 仓库架构与包组织

### 2.1 Monorepo 结构
仓库采用 **pnpm workspace（`pnpm@10.15.1`）+ Turborepo（`turbo.json`）+ tsdown（ESM/CJS 双入口打包）** 管理，根目录 `pnpm-workspace.yaml` 声明工作区为 `.`、`packages/*`、`examples/*`：
- **根包 `xlt-token`**（`package.json`、`src/index.ts`）：仅一行 `export * from "@xlt-token/nestjs";`，作为向后兼容门面包，方便旧项目继续 `import from 'xlt-token'`；同时随包发布 `skills/`（AI Agent 技能指引）。
- **`packages/*`（共 9 个发布/内部子包，版本统一锁定为 `2.5.0`）**：

| 子包 | 职责定位 | 运行时直接依赖（内部/外部） | Peer 依赖 |
| --- | --- | --- | --- |
| `@xlt-token/core` | 框架无关鉴权引擎、`HttpContext`、`XltInstance`、`XltTokenStore` 契约、`MemoryStore`、`UuidStrategy`、Token Lifecycle、审计事件、错误体系 | `es-toolkit`, `ms`（**零框架依赖**） | 无 |
| `@xlt-token/jwt` | 有状态 JWT 策略、`kid` 密钥环管理、算法白名单与 HMAC 密钥强度校验 | `@xlt-token/core`, `jsonwebtoken` | 无 |
| `@xlt-token/store-redis` | 框架无关 Redis 存储适配器（`RedisStore` 面向 node-redis，`IORedisStore` 面向 ioredis Standalone/Sentinel/Cluster） | `@xlt-token/core` | `redis` (optional), `ioredis` (optional) |
| `@xlt-token/store-contract` | 共享 `XltTokenStore` 行为契约测试套件（含原子操作与 `scan` 一致性断言） | `@xlt-token/core`, `vitest` | 无 |
| `@xlt-token/nestjs` | NestJS 集成：`XltTokenModule`、`XltTokenGuard`、`XltAbstractLoginGuard`、7 个声明式装饰器、Nest HTTP 异常映射与兼容 Store 包装 | `@xlt-token/core`, `@xlt-token/jwt`, `@xlt-token/store-redis`, `uuid` | `@nestjs/common`, `@nestjs/core`, `reflect-metadata`, `rxjs` |
| `@xlt-token/express` | Express 适配器：`xltTokenMiddleware`、路由级校验中间件、忽略路由匹配、错误映射与 `xltErrorHandler` | `@xlt-token/core` | `express` (`^4.18 \|\| ^5`) |
| `@xlt-token/fastify` | Fastify 插件适配器：显式 `XltInstance` 绑定、`preHandler` Hook、路由 `config.xlt` 策略与 `@fastify/cookie` 检测 | `@xlt-token/core`, `fastify-plugin` | `fastify` (`^4 \|\| ^5`) |
| `@xlt-token/observability` | 审计事件导出器：结构化日志 Sink、异常隔离多 Sink 组合、OpenTelemetry Metrics/Span 桥接 | `@xlt-token/core` | `@opentelemetry/api` (optional) |
| `@xlt-token/inspector` | 内置监控台：环形事件缓冲、鉴权/只读保护的数据桥（`createInspectorBridge`）、Fastify/Express 零编译依赖挂载器与单文件 HTML 页面 | `@xlt-token/core` | 无 |

- **`examples/*`**：包含 `examples/nestjs`、`examples/express`、`examples/fastify` 三个完整可运行示例，用于演示多端/JWT/可观测性/Inspector 集成并参与工作区 `typecheck`。
- **`docs/`**：基于 VitePress + `@shikijs/vitepress-twoslash` 的在线文档站（支持文档内 TS 代码类型校验），另维护 `llms.txt` 与 `skills/` 面向 AI 生态。

### 2.2 依赖拓扑与解耦设计
整个仓库呈现清晰的**星型分层依赖拓扑**：
1. **严格单向依赖**：所有扩展包与框架适配器只依赖 `@xlt-token/core`（仅 `@xlt-token/nestjs` 为开箱即用和向后兼容额外依赖了 `@xlt-token/jwt` 与 `@xlt-token/store-redis`），`core` 绝不反向依赖任何框架、Redis 客户端或 JWT 库。
2. **HTTP 边界抽象（`HttpContext`）**：`packages/core/src/http/context.ts` 定义极简的 `HttpContext` 接口（只读 `headers`/`cookies`/`query`、请求级 `state`、写入 `setHeader`/`setCookie` 以及 `raw<T>()` 逃生口）。各适配器（`packages/nestjs/src/http/nest-bridge.ts`、`packages/express/src/context.ts`、`packages/fastify/src/context.ts`）负责将框架原生 `req/res` 转换为 `HttpContext`，再把 `ctx.state`（如 `stpLoginId`、`stpToken`）回写到框架习惯位置。
3. **显式实例解耦（`XltInstance`）**：`packages/core/src/instance/xlt-instance.ts` 提供无全局副作用的 `createXltInstance()`，封装隔离的 `{ config, store, strategy, stpLogic, stpPermLogic }`；传统 `createXltToken()`（`packages/core/src/factory.ts`）则是 `createXltInstance()` + `setDefaultXltInstance()` 的语法糖。新适配器（`@xlt-token/fastify`）和工具包（`@xlt-token/inspector`）强制接收显式 `XltInstance`，彻底避免多实例间的全局静态状态污染。
4. **插件契约解耦**：存储通过 `XltTokenStore` 契约解耦（并由 `@xlt-token/store-contract` 统一验证行为一致性）；Token 格式与验签通过泛型 `TokenStrategy<TPayload>` 解耦；审计事件通过只推不拉的 `XltEventSink` 解耦；业务权限数据通过 `StpInterface` 解耦。

---

## 3. 核心实现与设计亮点

### 3.1 认证与鉴权主流程（`StpLogic` & `StpPermLogic`）
- **Token 提取优先级**（`packages/core/src/auth/stp-logic.ts` `getTokenValue`）：按 `Header`（自动剥离 `tokenPrefix` 如 `Bearer ` 并 `trim`）→ `Cookie` → `Query` 顺序读取，均受 `isReadHeader` / `isReadCookie` / `isReadQuery` 开关控制。
- **双模式解析（UUID vs 有状态 JWT）**（`_resolveLoginId` / `_resolveLoginIdJwt`）：
  - **UUID 模式**：查 `${tokenName}:login:token:${token}`，识别 `BE_REPLACED` / `KICK_OUT` 哨兵值以精确返回下线原因；若开启 `activeTimeout`，校验 `${tokenName}:login:lastActive:${token}` 空闲时间并保留 TTL 更新活跃时间戳。
  - **JWT 模式**：先通过 `strategy.verifyToken(token)` 验签提取 `sub` 与 `jti`，再查 `${tokenName}:jwt-blacklist:${jti}` 判断是否被踢/被顶/登出，同样支持 `activeTimeout`。
  - 校验通过后将 `stpLoginId` / `stpToken` 写入 `ctx.state`，由框架适配器同步至 `request.stpLoginId` / `request.stpToken`。
- **多端并发与顶号/互踢矩阵**（`login()`）：
  - `deviceConcurrent: false`：新登录直接触发 `_kickoutAllDevices` 踢掉该账号所有设备。
  - `deviceConcurrent: true, isConcurrent: false`：同 `device` 互踢，旧会话标记 `BE_REPLACED` 并触发 `token.replaced` 审计事件。
  - `deviceConcurrent: true, isConcurrent: true, isShare: true`：同 `device` 复用有效旧 Token（JWT 模式会二次验签并确认未进黑名单）。
  - 所有设备会话统一维护在 `${tokenName}:login:session-list:${loginId}` 索引中，采用 `setIfAbsent` + `compareAndSet` 乐观锁更新。
- **权限与角色引擎**（`packages/core/src/auth/stp-perm-logic.ts`）：
  - 支持 `permCacheTimeout`（`0` 不缓存、`-1` 永久、正数秒数缓存至 Store），权限匹配支持 `matchPermission` 通配符，校验支持 `XltMode.AND` / `XltMode.OR`，失败抛出稳定错误码 `PERMISSION_DENIED` / `ROLE_DENIED`（HTTP 403）。

### 3.2 原子化 Store 契约与 Redis Lua 实现
- **原子契约设计**（`packages/core/src/store/xlt-token-store.interface.ts`）：v2.0 升级后的 `XltTokenStore` 不再是简单 KV，而是显式建模 TTL 语义（`finiteTtl` / `persistentTtl` / `keepTtl`）与原子原语：`get`（返回 `{ value, expiresAt }`）、`getAndDelete`、`setIfAbsent`、`compareAndSet`、`compareAndDelete`、`touch`、`scan`。
- **Redis 服务端原子性**（`packages/store-redis/src/redis-store.ts`、`ioredis-store.ts`）：
  - `compareAndSet` / `compareAndDelete`、`touch`、`getAndDelete` 全部通过内联 **Lua 脚本**（`COMPARE_AND_MUTATE_SCRIPT`、`TOUCH_SCRIPT`、`GET_AND_DELETE_SCRIPT`）在 Redis 服务端单次原子执行，避免竞态条件。
  - **Redis Cluster 兼容**：`IORedisStore.scan()` 自动检测 `redisClient.nodes?.("master")`，通过 `${clientIndex}:${redisCursor}` 复合游标顺序遍历所有 Master 节点；同时 `XltTokenKeys` 对 Token Family 相关键使用 Hash Tag（`lifecycle:{${familyId}}:state`）保证同 Slot。
- **MemoryStore 细节**（`packages/core/src/store/memory-store.ts`）：定时器均调用 `.unref?.()` 防止阻塞进程退出；超过 32 位有符号毫秒上限（~24.85 天）时打警告并退化为访问时惰性过期清理。
- **契约测试套件**（`packages/store-contract/src/store-contract.ts`）：通过 `defineStoreContract()` 对 20 并发 `setIfAbsent`、20 并发 `getAndDelete`、CAS 失败不变性、`touch` 以及 150 键游标 `scan` 去重完整性进行统一验证。

### 3.3 Token 机制、Lifecycle 与安全设计
- **有状态 JWT 密钥环与防降级**（`packages/jwt/src/jwt-config.ts`、`jwt-strategy.ts`）：
  - 强制要求配置 `activeKid` 与 `keys[]`，支持 `HS256/384/512`、`RS256/384/512`、`ES256/384/512` 白名单；拒绝 `none` 或未声明算法。
  - **HMAC 密钥强度硬校验**：`assertStrongHmacSecret` 强制要求对称密钥至少 32 字节（支持 string / Buffer / KeyObject）。
  - **验签防算法混淆**：`verifyToken` 先解码 header 强制校验 `kid` 存在且命中密钥环，校验 `header.alg === key.algorithm`，并向 `jsonwebtoken.verify` 传入单元素白名单 `algorithms: [key.algorithm]`，彻底阻断 alg confusion / kid 注入。
- **Refresh Token 轮转与重放检测**（`packages/core/src/lifecycle/token-lifecycle.ts`、`stp-logic.ts`）：
  - 配置支持 `fixed` 与 `sliding` 过期模式以及 `refresh.rotate` / `replayDetection`（`off` / `token` / `family`），并做配置校验（如 `refresh.ttl < expiration.ttl` 抛 `CONFIG_INVALID`）。
  - `refreshToken()` 基于 `compareAndSet` 原子推进 `TokenFamilyState.generation`；若 CAS 失败判定并发重放（`TOKEN_REPLAYED`）并触发 `revokeFamilyAfterReplay`。
- **临时 Token 原子消费**（`consumeTempToken`）：基于 `store.getAndDelete` 在单一原子操作中读取并删除，保证 20 并发消费时仅 1 个请求成功，适用于一次性邀请/密码重置链接。
- **脱敏边界与错误体系**：
  - 所有审计事件（`XltAuditEvent`）禁止携带原始 Token、Cookie、Header 等敏感字段，统一采用 `sha256(token).hex.slice(0, 16)` 生成 16 位指纹（`fingerprintToken`）。
  - `XltError`（`packages/core/src/exceptions/xlt-error.ts`）统一定义 10 个稳定错误码（`TOKEN_MISSING`、`TOKEN_INVALID`、`TOKEN_TIMEOUT`、`TOKEN_FREEZE`、`TOKEN_REPLACED`、`TOKEN_KICKED_OUT`、`PERMISSION_DENIED`、`ROLE_DENIED`、`SAFE_REQUIRED`、`CONFIG_INVALID`）与 HTTP 状态码，适配器层（NestJS / Express / Fastify）一致映射。
  - `loginId` 禁止包含 `:` 字符（`stp-logic.ts`），防止 Redis/Store Key 命名空间注入。

### 3.4 扩展点生态（框架适配、可观测性、Inspector）
- **NestJS 适配器**（`packages/nestjs/src/`）：提供 `XltTokenModule.forRoot` / `forRootAsync`、`XltTokenGuard`（黑白名单双模式 + 自动识别 `@XltCheckPermission`/`@XltCheckRole`/`@XltCheckSafe`）、可扩展抽象基类 `XltAbstractLoginGuard`（`requiresLogin` / `onAuthSuccess` / `onAuthFail` 钩子）及 7 个装饰器。
- **Express / Fastify 适配器**：
  - Express（`packages/express/src/`）通过 `xltMiddleware` + 路由级校验中间件 + `xltErrorHandler` 接入；
  - Fastify（`packages/fastify/src/plugin.ts`）基于 `fastify-plugin` 强制要求传入显式 `XltInstance`，在 `onReady` 钩子检查 `isReadCookie` 与 `@fastify/cookie` 依赖，在 `preHandler` 中合并插件级与路由 `config.xlt` 策略。
- **可观测性导出器**（`packages/observability/src/`）：
  - `createLoggerEventSink` 输出固定 `xlt-token.audit.v1` snake_case JSON schema，白名单拷贝字段丢弃未知字段，默认将踢出/顶号/family 撤销归为 `warn`；
  - `composeEventSinks` 隔离多 Sink 的同步异常与 Promise 拒绝；
  - `createOpenTelemetryEventSink` 以可选 peer 依赖动态加载 `@opentelemetry/api`，上报 `xlt.audit.events` Counter 并向活跃 Span 写入 `xlt.<type>` 事件。
- **内置监控台 Inspector**（`packages/inspector/src/`）：
  - `createEventBufferSink` 将推模式事件流转为带自增游标 `seq` 的内存环形缓冲（默认 500 条）；
  - `createInspectorBridge` **强制要求传入 `auth` 鉴权回调**（缺失直接创建期抛错），**默认只读**（需显式 `allowMutations: true` 才开放踢人/强制下线），设备列表自动脱敏为 `tokenFingerprint`；
  - `mountInspectorOnFastify` / `mountInspectorOnExpress` 使用结构化类型胶水挂载，实现零框架编译期依赖。

---

## 4. 工程化与质量体系

### 4.1 构建、格式化与静态检查
- **双格式构建（tsdown）**：根包及所有子包均通过 `tsdown`（`tsdown.config.ts`、`build/dual-package-exports.ts`）输出 `dist/index.mjs`、`dist/index.cjs`、`dist/index.d.mts`、`dist/index.d.cts`，且标记 `"type": "module"` 与 `"sideEffects": false`。
- **Rust 工具链 Lint & Format**：采用 `oxlint`（`.oxlintrc.json`，启用 `typescript` / `unicorn` / `oxc` 插件，`correctness: error`、`suspicious: warn`）与 `oxfmt`（`.oxfmtrc.json`），速度极快。
- **工作区编排**：同时配置了 `turbo.json` 与自研零依赖拓扑执行脚本 `scripts/run-workspace-task.mjs`（支持按序跨包执行 `build` / `typecheck` / `test:cov` / `test:e2e`）。

### 4.2 测试体系与覆盖率门禁
- **多层测试**：
  - 单元测试：各子包使用 Vitest + `@vitest/coverage-v8`（NestJS 使用 `unplugin-swc` 加速装饰器编译），`packages/core/vitest.config.ts` 设定覆盖率底线 `lines 80% / functions 90% / branches 80% / statements 80%`；`packages/nestjs/vitest.config.ts` 设定 `80% / 80% / 75% / 80%`。
  - 契约测试：`@xlt-token/store-contract` 为 `MemoryStore`、`RedisStore`、`IORedisStore` 提供统一行为验证。
  - 类型兼容测试：`@xlt-token/store-redis` 的 `typecheck` 额外针对官方客户端类型跑独立 `tsc --noEmit ... test/client-types.spec.ts`。
  - 端到端测试：NestJS、Express、Fastify 适配器均配有独立 `vitest.e2e.config.ts` 跑真实 HTTP 链路 E2E。
  - 文档代码测试：VitePress 集成 `@shikijs/vitepress-twoslash`，构建文档时同步校验示例代码类型。

### 4.3 定制架构与安全门禁脚本
仓库 `scripts/` 目录下沉淀了 4 个高价值工程守门脚本，全部接入根 `package.json` 的 `check:quality` 与 `release:check`：
1. **包边界守卫**（`scripts/check-package-boundaries.mjs`）：扫描所有 `packages/*/src/**/*.ts` 的 `import`/`export`，强制执行白名单依赖矩阵（例如禁止 `core` 依赖任何其他 `@xlt-token/*`，禁止除 `nestjs` 外的子包互相引用），并禁止跨包引用 `/src/` 内部路径或相对路径逃逸。
2. **安全不变量检查**（`scripts/check-security-invariants.mjs`）：静态断言三项红线——① `XltAuditEvent` 接口不得包含 `token` / `rawToken` / `accessToken` / `refreshToken` / `jwt` / `headers` / `cookies` 等 12 个敏感字段；② `fingerprintToken` 必须使用 `sha256(token).hex.slice(0, 16)`；③ `core` 配置不得重新引入旧版 `jwt.secret`。
3. **发布门禁检查**（`scripts/check-release-gates.mjs`）：校验根包、9 个子包及 3 个示例包版本与根版本严格一致，所有内部依赖范围必须为 `^<version>` 或 `workspace:`，锁定 `packageManager: "pnpm@10.15.1"`，校验 `CHANGELOG.md` 包含当前版本段落及 4 篇核心发布文档存在。
4. **冒烟性能基准**（`scripts/run-smoke-benchmarks.mjs`）：加载构建产物 `packages/core/dist/index.mjs`，执行 500 轮 `login + checkLogin` 循环，校验功能正确且总耗时不超过 5000ms。

### 4.4 CI/CD 工作流
- **CI**（`.github/workflows/ci.yml`）：PR 与 `master` push 在 Node 20 / 22 矩阵下执行 `pnpm install --frozen-lockfile` + `pnpm run check:quality`（串联格式、Lint、Typecheck、边界、安全、全包单测覆盖率 + E2E、全包构建），并独立运行 `docs:build`。
- **Publish**（`.github/workflows/publish.yml`）：GitHub Release 发布或手动 tag dispatch 触发，先通过完整 `pnpm run release:check`（在 `check:quality` 基础上增加发布门禁、冒烟基准与文档构建），再执行 `pnpm publish -r --access public --no-git-checks`。

---

## 5. 整体评价与可关注点

### 5.1 架构优势
1. **边界清晰且由脚本强制兜底**：`core` 零框架依赖、`HttpContext` 隔离 HTTP 差异、`XltInstance` 隔离多认证域，配合 `check-package-boundaries.mjs` 与 `check-security-invariants.mjs` 把架构约束变成了自动化 CI 红线，而非口头约定。
2. **Store 契约设计扎实**：显式 TTL 联合类型 + Lua 原子操作 + 独立 `@xlt-token/store-contract` 契约测试 + Redis Cluster 多 Master 扫描，达到生产级存储抽象水准。
3. **安全默认值友好**：全局守卫默认 `defaultCheck: true`（默认安全）、JWT 强制 `kid` 与算法严格匹配及 32 字节 HMAC 密钥底线、审计事件强制脱敏指纹、Inspector 强制 `auth` 回调且默认只读。
4. **可观测与运维闭环完整**：从核心脱敏事件 → `observability`（日志/OTel）→ `inspector`（实时监控台）形成完整链路，且对业务主流程做了异常隔离。

### 5.2 潜在复杂度与值得进一步关注的模块
基于对源码的逐行审阅，以下几处实现细节值得后续演进时重点关注：
1. **`StpLogic` 单类体积偏大且存在疑似死代码**（`packages/core/src/auth/stp-logic.ts`，43KB）：
   - 登录/多端/JWT 黑名单/Token Family/二级认证/临时 Token/分页查询/审计投递均堆叠在单一 `StpLogic` 类中，且大量方法存在 `if (this._isJwtMode()) { ... } else { ... }` 双分支重复逻辑，后续可考虑按能力域拆分为内部协作者或把 JWT/Opaque 差异进一步收敛到策略适配层。
   - 文件内存在私有方法 `private async replaced(loginId, device)`（与 `_replacedToken` 逻辑重复，且内部对 `sessionKey` 做了两次相同 `getStoreValue`），未被类内调用，疑似历史重构残留。
2. **Token Family 重放撤销的完整度**（`packages/core/src/auth/stp-logic.ts` `createTokenFamily` / `refreshToken` / `revokeFamilyAfterReplay`）：
   - `familyId` 目前直接复用初始 `token` 字符串而非独立随机 ID，且每次 `refreshToken` 会以 `nextToken` 为 key 写入新一份 `tokenFamilyStateKey`；当发生并发重放触发 `revokeFamilyAfterReplay(stateKey)` 时，仅将旧 `stateKey` 状态置为 `revoked`（TTL 1s），并未级联撤销已成功轮转出的新一代 `nextToken` 及其 `tokenKey`/JWT 黑名单。若面向严格 OAuth2 风格的 `replayDetection: "family"` 场景，建议引入独立 `familyId` 主键并维护活跃代际索引以实现全家族即时吊销。
3. **乐观锁 CAS 无界重试风险**（`packages/core/src/auth/stp-logic.ts` `_addToSessionList` / `_removeFromSessionList`，`packages/core/src/session/xlt-session.ts` `mutate`）：
   - 三处均使用 `for (;;) { ... compareAndSet ... }` 无上限自旋循环，在极端高并发写同一账号会话数据时缺少最大重试次数与退避机制，存在活锁或持续放大 Redis 负载的风险。
4. **`writeOfflineRecord` 悬空 Promise**（`packages/core/src/auth/stp-logic.ts`）：
   - `_replacedToken`、`logout`、`kickout`、`logoutByDevice`、`kickoutByDevice`、`kickoutByToken` 多处调用 `this.writeOfflineRecord(...)` 时均未 `await` 且未附加 `.catch()`；当 Store 写入偶发失败或运行在短生命周期环境（如 Serverless）时，可能引发未处理异常或记录丢失。
5. **大规模在线用户扫描开销**（`packages/core/src/auth/stp-logic.ts` `getOnlineLoginIds` / `getOnlineCount`）：
   - 两个方法每次调用均执行全量 `scanStoreKeys` 遍历所有 `session-list:*` 键后再在内存中分页或计数，在中小型应用无压力，但在十万/百万级在线会话规模下会对 Redis 造成明显延迟，生产环境启用 Inspector 轮询 `/overview`、`/sessions` 时需留意调用频率。
6. **文档与辅助脚本的小幅同步滞后**：
   - `README.md` 的包结构表仅列出 5 个子包，未同步新增的 `@xlt-token/fastify`、`@xlt-token/observability`、`@xlt-token/inspector` 与 `@xlt-token/store-contract`；
   - `scripts/run-workspace-task.mjs` 的 `sortKey` 拓扑表未显式列出 `fastify` / `observability` / `inspector`（虽当前因 `core` 排第一仍可正常运行，建议显式补全）。

DONE
