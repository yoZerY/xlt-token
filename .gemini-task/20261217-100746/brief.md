# 开发任务：第二阶段 B 批 — 多存储生态（PostgreSQL / MongoDB / Valkey）与大规模在线检索优化

A 批（JWT 动态密钥运维）已全部验收通过。本批完成 **B 批：多存储生态与大规模在线检索优化**，参考 `docs/archive/17-v2.5-prd.md`（R6.1–R10.2）与现有 `packages/store-redis/`、`packages/store-contract/` 的工程结构。

## 核心需求清单
1. **Store 五维能力矩阵（`@xlt-token/core` & `@xlt-token/store-contract`）**
   - 在 `@xlt-token/core` 定义 `StoreCapabilities` 接口，显式表达五个维度：`atomicConsume`（boolean）、`ttl`（`"native" | "lazy" | "ttl-index"`）、`scan`（`"cursor" | "offset" | "full"`）、`batch`（boolean）、`transaction`（boolean）。
   - 在 `XltTokenStore` 接口上增加可选 `readonly capabilities?: StoreCapabilities`，并在 `MemoryStore`、`RedisStore`、`IORedisStore` 上补充准确的 `capabilities` 声明。
   - 在 `@xlt-token/store-contract` 保持 `defineStoreContract` 完全向后兼容，并在存在 `capabilities` 时校验声明合法性。

2. **新增 3 个官方 Store 子包（版本统一锁定为 `2.5.0`，模仿 `packages/store-redis` 的构建/测试/导出配置）**
   - **重要依赖约束**：三个新包均定义最小结构化客户端接口（不强依赖外部驱动包编译），将 `pg` / `mongodb` / `redis` / `ioredis` 声明在 `peerDependencies` 且在 `peerDependenciesMeta` 标为 `optional: true`，**不要新增任何需要联网安装的 `dependencies` / `devDependencies`**（仅复用 workspace 已有依赖如 `@xlt-token/core`、`@xlt-token/store-contract`、`@xlt-token/store-redis`）。
   - **`packages/store-postgresql`（`@xlt-token/store-postgresql`）**：
     - 导出 `PostgresStore`、`createPostgresStore(client, options?)`、`PostgresQueryClient` 接口与 `capabilities`。
     - 基于单表（默认 `xlt_token_entries`，字段 `key TEXT PRIMARY KEY, value TEXT NOT NULL, expires_at BIGINT NULL`）使用参数化 SQL 实现 `XltTokenStore` 全部 9 个方法（`get`、`set`、`delete`、`getAndDelete`、`setIfAbsent`、`compareAndSet`、`compareAndDelete`、`touch`、`scan`）以及 `ensureSchema()` 建表语句、惰性过期与 `purgeExpired()` 清理方法。
     - 编写完整单元测试（通过内存 SQL 执行器模拟 `PostgresQueryClient`），接入 `defineStoreContract` 契约测试。
   - **`packages/store-mongodb`（`@xlt-token/store-mongodb`）**：
     - 导出 `MongoDbStore`、`createMongoDbStore(collection, options?)`、`MongoCollectionLike` 接口与 `capabilities`。
     - 使用原子文档操作（`findOneAndDelete`、`findOneAndUpdate`、`insertOne`、`updateOne`、`deleteOne`、`find`）实现 `XltTokenStore` 全部 9 个方法，处理 `expiresAt`（Date/毫秒）惰性过期语义，提供 `ensureIndexes()` 创建 TTL 索引。
     - 编写完整单元测试（通过内存文档集合模拟器），接入 `defineStoreContract` 契约测试。
   - **`packages/store-valkey`（`@xlt-token/store-valkey`）**：
     - 导出 `ValkeyStore`、`IOValkeyStore`、`createValkeyStore` 与 `capabilities`（复用 `@xlt-token/store-redis` 的 `RedisStore` / `IORedisStore` 协议兼容层并显式声明 Valkey/KeyDB 兼容能力矩阵与元数据）。
     - 编写完整单元测试，接入 `defineStoreContract` 契约测试。

3. **大规模在线用户检索优化（`@xlt-token/core`）**
   - 在 `XltTokenConfig` 中新增可选配置 `onlineIndexEnabled?: boolean`（默认 `false`，保持 100% 向后兼容）。
   - 开启 `onlineIndexEnabled: true` 时，`SessionManager` 在用户上线（从 0 设备到有设备）和全部设备下线（含 `logoutByLoginId`、`_kickoutAllDevices`、`removeFromSessionList` 清空等路径）时通过有界 CAS 维护在线索引键（如 `${tokenName}:login:online-index`），`getOnlineLoginIds` 与 `getOnlineCount` 直接从索引分页与计数，避免全量 `SCAN` 拖慢 Redis；未开启时保持原有 `scanStoreKeys` 逻辑。
   - 在 `@xlt-token/core` 补充单元测试：验证开启 `onlineIndexEnabled: true` 时登录、多端、登出、踢下线后 `getOnlineLoginIds` / `getOnlineCount` 准确且不触发 `store.scan`。

4. **工程门禁与工作区拓扑同步**
   - 在 `scripts/check-package-boundaries.mjs` 的 `packageRules` 中新增 `@xlt-token/store-postgresql`、`@xlt-token/store-mongodb`、`@xlt-token/store-valkey`（`store-valkey` 允许依赖 `@xlt-token/core` 和 `@xlt-token/store-redis`）。
   - 在 `scripts/run-workspace-task.mjs` 的 `sortKey` 拓扑表中加入这三个新包（排在 `store-redis` 之后）。

## 约束与交接
- 严格遵守包边界、安全不变量与 `2.5.0` 版本一致性。
- 不要执行 `git commit` 或 `git push`。
- 写完代码与单元测试后直接做静态自检（不必在沙箱强行跑 `pnpm`），将改动文件清单与核心设计写入任务目录 `result.md`，全部完成后最后一行单独写 `DONE`。宿主机上的 workspace 链接、全量测试与 Code Review 由我立即接手执行。