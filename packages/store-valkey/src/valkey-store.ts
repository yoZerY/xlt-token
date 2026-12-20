import type { StoreCapabilities } from "@xlt-token/core";
import {
  IORedisStore,
  RedisStore,
  type IORedisClient,
  type IORedisScanClient,
  type RedisClient,
  type RedisScanReply,
} from "@xlt-token/store-redis";

export type ValkeyClient = RedisClient;
export type ValkeyScanReply = RedisScanReply;
export type IOValkeyClient = IORedisClient;
export type IOValkeyScanClient = IORedisScanClient;

export type ValkeyEngine = "valkey" | "keydb";

export interface ValkeyCompatibilityMetadata {
  readonly engine: ValkeyEngine;
  readonly protocol: "RESP2/RESP3";
  readonly minSupportedVersions: Readonly<Record<ValkeyEngine, string>>;
  readonly atomicStrategy: "lua-eval";
  readonly clusterScanSupported: boolean;
}

export interface ValkeyStoreOptions {
  /** 目标后端引擎标识，默认 "valkey"（支持 "valkey" | "keydb"） */
  engine?: ValkeyEngine;
  /** 显式指定底层客户端风格，省略时由 createValkeyStore 自动识别 */
  clientType?: "node-redis" | "ioredis";
}

export const VALKEY_STORE_CAPABILITIES: StoreCapabilities = Object.freeze({
  atomicConsume: true,
  ttl: "native",
  scan: "cursor",
  batch: true,
  transaction: true,
});

export const VALKEY_COMPATIBILITY_METADATA: ValkeyCompatibilityMetadata = Object.freeze({
  engine: "valkey",
  protocol: "RESP2/RESP3",
  minSupportedVersions: Object.freeze({
    valkey: "7.2",
    keydb: "6.3",
  }),
  atomicStrategy: "lua-eval",
  clusterScanSupported: true,
});

function buildMetadata(
  engine: ValkeyEngine,
  clusterScanSupported: boolean,
): ValkeyCompatibilityMetadata {
  return Object.freeze({
    ...VALKEY_COMPATIBILITY_METADATA,
    engine,
    clusterScanSupported,
  });
}

export class ValkeyStore extends RedisStore {
  override readonly capabilities: StoreCapabilities = VALKEY_STORE_CAPABILITIES;
  readonly compatibility: ValkeyCompatibilityMetadata;

  constructor(client: ValkeyClient, options: Pick<ValkeyStoreOptions, "engine"> = {}) {
    super(client);
    this.compatibility = buildMetadata(options.engine ?? "valkey", false);
  }
}

export class IOValkeyStore extends IORedisStore {
  override readonly capabilities: StoreCapabilities = VALKEY_STORE_CAPABILITIES;
  readonly compatibility: ValkeyCompatibilityMetadata;

  constructor(client: IOValkeyClient, options: Pick<ValkeyStoreOptions, "engine"> = {}) {
    super(client);
    this.compatibility = buildMetadata(options.engine ?? "valkey", true);
  }
}

function isIOValkeyClient(client: ValkeyClient | IOValkeyClient): client is IOValkeyClient {
  if (typeof (client as IOValkeyClient).nodes === "function") return true;
  if (typeof client.scan === "function" && client.scan.length >= 5) return true;
  if (typeof client.eval === "function" && client.eval.length >= 3) return true;
  return false;
}

export function createValkeyStore(
  client: ValkeyClient,
  options?: ValkeyStoreOptions & { clientType?: "node-redis" },
): ValkeyStore;
export function createValkeyStore(
  client: IOValkeyClient,
  options?: ValkeyStoreOptions & { clientType?: "ioredis" },
): IOValkeyStore;
export function createValkeyStore(
  client: ValkeyClient | IOValkeyClient,
  options?: ValkeyStoreOptions,
): ValkeyStore | IOValkeyStore;
export function createValkeyStore(
  client: ValkeyClient | IOValkeyClient,
  options: ValkeyStoreOptions = {},
): ValkeyStore | IOValkeyStore {
  if (options.clientType === "ioredis") {
    return new IOValkeyStore(client as IOValkeyClient, { engine: options.engine });
  }
  if (options.clientType === "node-redis") {
    return new ValkeyStore(client as ValkeyClient, { engine: options.engine });
  }
  if (isIOValkeyClient(client)) {
    return new IOValkeyStore(client, { engine: options.engine });
  }
  return new ValkeyStore(client as ValkeyClient, { engine: options.engine });
}
