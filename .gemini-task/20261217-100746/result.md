# 第二阶段 B 批执行记录：多存储生态与大规模在线检索优化

## 1. Store 五维能力矩阵（已完成）
- `packages/core/src/store/xlt-token-store.interface.ts`：新增 `StoreTtlCapability`（`"native" | "lazy" | "ttl-index"`）、`StoreScanCapability`（`"cursor" | "offset" | "full"`）与 `StoreCapabilities` 五维接口（`atomicConsume`、`ttl`、`scan`、`batch`、`transaction`）；在 `XltTokenStore` 上新增可选 `readonly capabilities?: StoreCapabilities`。
- `packages/core/src/index.ts`：导出 `StoreCapabilities`、`StoreTtlCapability`、`StoreScanCapability`。
- `packages/core/src/store/memory-store.ts`：为 `MemoryStore` 声明冻结 `capabilities`（`atomicConsume: true, ttl: "native", scan: "offset", batch: false, transaction: false`）。
- `packages/store-redis/src/redis-store.ts`、`packages/store-redis/src/ioredis-store.ts`：为 `RedisStore` 与 `IORedisStore` 声明冻结 `capabilities`（`atomicConsume: true, ttl: "native", scan: "cursor", batch: true, transaction: true`）。
- `packages/store-contract/src/store-contract.ts`、`packages/store-contract/src/index.ts`：保持 `defineStoreContract` 完全向后兼容，新增 `assertValidStoreCapabilities` 并在存在 `store.capabilities` 时自动校验五维声明合法性。

## 2. 新增 3 个官方 Store 子包（已完成）
- `packages/store-postgresql`（`@xlt-token/store-postgresql@2.5.0`）：
  - 新增 `package.json`、`tsconfig.json`、`tsdown.config.ts`、`vitest.config.ts`、`README.md`、`src/postgres-store.ts`、`src/index.ts`、`test/postgres-store.spec.ts`。
  - `pg` 声明为可选 `peerDependencies`（无额外联网依赖），定义最小结构化 `PostgresQueryClient`。
  - 基于单表（默认 `xlt_token_entries`，校验表名防注入）以参数化 SQL 实现全部 9 个 `XltTokenStore` 方法、`ensureSchema()`、`purgeExpired()` 与惰性过期，声明 `POSTGRES_STORE_CAPABILITIES`（`ttl: "lazy", scan: "cursor", transaction: true`），通过内存 SQL 模拟器接入 `defineStoreContract`。
- `packages/store-mongodb`（`@xlt-token/store-mongodb@2.5.0`）：
  - 新增 `package.json`、`tsconfig.json`、`tsdown.config.ts`、`vitest.config.ts`、`README.md`、`src/mongodb-store.ts`、`src/index.ts`、`test/mongodb-store.spec.ts`。
  - `mongodb` 声明为可选 `peerDependencies`（无额外联网依赖），定义最小结构化 `MongoCollectionLike`（兼容驱动 v5/v6 返回结构）。
  - 使用原子文档操作（`findOneAndDelete`、`findOneAndUpdate`、`insertOne`、`updateOne`、`deleteOne`、`find`）实现全部 9 个方法，支持 `Date`/毫秒级 `expiresAt` 惰性过期、`ensureIndexes()` TTL 索引与 `purgeExpired()`，声明 `MONGODB_STORE_CAPABILITIES`（`ttl: "ttl-index", scan: "cursor"`），通过内存文档集合模拟器接入 `defineStoreContract`。
- `packages/store-valkey`（`@xlt-token/store-valkey@2.5.0`）：
  - 新增 `package.json`、`tsconfig.json`、`tsdown.config.ts`、`vitest.config.ts`、`README.md`、`src/valkey-store.ts`、`src/index.ts`、`test/valkey-store.spec.ts`。
  - 复用 `@xlt-token/store-redis` 的 `RedisStore` / `IORedisStore` 协议兼容层，`redis` / `ioredis` 声明为可选 `peerDependencies`。
  - 导出 `ValkeyStore`、`IOValkeyStore`、`createValkeyStore`、`VALKEY_STORE_CAPABILITIES` 与 `VALKEY_COMPATIBILITY_METADATA`（显式声明 Valkey/KeyDB 兼容版本与 Lua `EVAL` 原子策略），两者均接入 `defineStoreContract`。

## 3. 大规模在线用户检索优化（已完成）
- `packages/core/src/config/xlt-token-config.ts`：在 `XltTokenConfig` 中新增可选 `onlineIndexEnabled?: boolean`，在 `DEFAULT_XLT_TOKEN_CONFIG` 中默认置为 `false`，保持 100% 向后兼容。
- `packages/core/src/config/xlt-token-keys.ts`：新增 `onlineIndexKey()`（`${tokenName}:login:online-index`）。
- `packages/core/src/auth/session-manager.ts`：
  - 新增 `addToOnlineIndex` / `removeFromOnlineIndex`（基于 `runWithCasRetry` 有界 CAS 维护在线索引键）。
  - 在 `addToSessionList`（设备数从 0 到非 0）与 `removeFromSessionList`（清空最后一台设备）时同步维护在线索引。
  - 开启 `onlineIndexEnabled: true` 时，`getOnlineLoginIds` 与 `getOnlineCount` 直接读取在线索引分页/计数，避免全量 `SCAN`；未开启时保持原有 `scanStoreKeys` 逻辑。
- `packages/core/src/auth/stp-logic.ts`：在 `_kickoutAllDevices` 与 `logoutByLoginId` 直接删除 `sessionListKey` 后同步调用 `sessions.removeFromOnlineIndex(loginId)`。
- `packages/core/test/auth/online-index.spec.ts`：新增单元测试，验证开启 `onlineIndexEnabled: true` 时登录、多端、登出、踢下线、`logoutByLoginId`、`forceLogout` 与 `_kickoutAllDevices` 均准确维护在线列表且全程不触发 `store.scan`，同时验证默认关闭时保持原有 `scanStoreKeys` 行为。

## 4. 工程门禁与工作区拓扑同步（已完成）
- `scripts/check-package-boundaries.mjs`：在 `packageRules` 中新增 `@xlt-token/store-postgresql`、`@xlt-token/store-mongodb`、`@xlt-token/store-valkey`（`store-valkey` 允许依赖 `@xlt-token/core` 与 `@xlt-token/store-redis`）。
- `scripts/run-workspace-task.mjs`：在 `sortKey` 拓扑表中将三个新包排在 `@xlt-token/store-redis` 之后。
- `scripts/check-release-gates.mjs`：将三个新包的 `package.json` 纳入 `manifestPaths` 版本一致性检查。

## 静态自检结论
- 所有新包版本均锁定为 `2.5.0`，内部依赖均使用 `^2.5.0`，未新增任何需联网安装的 `dependencies` / `devDependencies`。
- 所有 TypeScript 相对导入均使用 `.js` 后缀，未跨包导入 `/src/` 内部路径，符合 `NodeNext` 与包边界规则。
- 未改动安全不变量（`XltAuditEvent` 脱敏字段、`fingerprintToken` 算法、无 legacy `jwt.secret` 配置），未执行 `git commit` / `git push`。
- 宿主机接手后可执行 workspace 链接、全量构建/类型检查/单测及三项门禁脚本验收。

DONE
