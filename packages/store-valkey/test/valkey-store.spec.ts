import { defineStoreContract } from "@xlt-token/store-contract";
import {
  IOValkeyStore,
  VALKEY_COMPATIBILITY_METADATA,
  VALKEY_STORE_CAPABILITIES,
  ValkeyStore,
  createValkeyStore,
  type IOValkeyClient,
  type ValkeyClient,
} from "../src/index.js";

function createInMemoryNodeRedisClient(): ValkeyClient {
  const values = new Map<string, { value: string; ttl: number }>();

  return {
    async get(key) {
      return values.get(key)?.value ?? null;
    },
    async ttl(key) {
      return values.get(key)?.ttl ?? -2;
    },
    async del(key) {
      return values.delete(key) ? 1 : 0;
    },
    async set(key, value, options) {
      if (options?.NX && values.has(key)) return null;
      values.set(key, { value, ttl: options?.EX ?? -1 });
      return "OK";
    },
    async eval(_script, options) {
      const key = options.keys[0]!;
      const entry = values.get(key);
      if (options.arguments.length === 0) {
        if (!entry) return null;
        values.delete(key);
        return [entry.value, entry.ttl];
      }
      if (options.arguments.length === 2) {
        if (!entry) return 0;
        const [mode, ttlSeconds] = options.arguments;
        values.set(key, {
          value: entry.value,
          ttl: mode === "persistent" ? -1 : Number(ttlSeconds),
        });
        return 1;
      }
      const [expected, nextValue, mode, ttlSeconds] = options.arguments;
      if (!entry || entry.value !== expected) return 0;
      if (mode === "delete") {
        values.delete(key);
        return 1;
      }
      values.set(key, {
        value: nextValue!,
        ttl: mode === "keep" ? entry.ttl : mode === "persistent" ? -1 : Number(ttlSeconds),
      });
      return 1;
    },
    async scan(cursor, options) {
      const regex = new RegExp(
        `^${options.MATCH.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`,
      );
      const matched = [...values.keys()].filter((key) => regex.test(key)).sort();
      const start = Number(cursor);
      const page = matched.slice(start, start + options.COUNT);
      const next = start + page.length;
      return { cursor: next < matched.length ? String(next) : 0, keys: page };
    },
  };
}

function createInMemoryIORedisClient(): IOValkeyClient {
  const values = new Map<string, { value: string; ttl: number }>();

  return {
    async get(key) {
      return values.get(key)?.value ?? null;
    },
    async ttl(key) {
      return values.get(key)?.ttl ?? -2;
    },
    async del(key) {
      return values.delete(key) ? 1 : 0;
    },
    async set(key: string, value: string, ...rest: unknown[]) {
      const hasNx = rest.includes("NX");
      if (hasNx && values.has(key)) return null;
      const exIndex = rest.indexOf("EX");
      const ttl = exIndex >= 0 ? Number(rest[exIndex + 1]) : -1;
      values.set(key, { value, ttl });
      return "OK";
    },
    async eval(_script, _keyCount, key, ...args) {
      const entry = values.get(key!);
      if (args.length === 0) {
        if (!entry) return null;
        values.delete(key!);
        return [entry.value, entry.ttl];
      }
      if (args.length === 2) {
        if (!entry) return 0;
        const [mode, ttlSeconds] = args;
        values.set(key!, {
          value: entry.value,
          ttl: mode === "persistent" ? -1 : Number(ttlSeconds),
        });
        return 1;
      }
      const [expected, nextValue, mode, ttlSeconds] = args;
      if (!entry || entry.value !== expected) return 0;
      if (mode === "delete") {
        values.delete(key!);
        return 1;
      }
      values.set(key!, {
        value: nextValue!,
        ttl: mode === "keep" ? entry.ttl : mode === "persistent" ? -1 : Number(ttlSeconds),
      });
      return 1;
    },
    async scan(cursor, _matchToken, pattern, _countToken, count) {
      const regex = new RegExp(
        `^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`,
      );
      const matched = [...values.keys()].filter((key) => regex.test(key)).sort();
      const start = Number(cursor);
      const page = matched.slice(start, start + count);
      const next = start + page.length;
      return [next < matched.length ? String(next) : "0", page];
    },
  };
}

describe("ValkeyStore & IOValkeyStore", () => {
  defineStoreContract("ValkeyStore", () => new ValkeyStore(createInMemoryNodeRedisClient()));
  defineStoreContract("IOValkeyStore", () => new IOValkeyStore(createInMemoryIORedisClient()));

  it("declares accurate capabilities and Valkey/KeyDB compatibility metadata", () => {
    const valkey = new ValkeyStore(createInMemoryNodeRedisClient());
    const keydb = new IOValkeyStore(createInMemoryIORedisClient(), { engine: "keydb" });

    expect(valkey.capabilities).toEqual(VALKEY_STORE_CAPABILITIES);
    expect(keydb.capabilities).toEqual(VALKEY_STORE_CAPABILITIES);
    expect(valkey.compatibility).toEqual({
      ...VALKEY_COMPATIBILITY_METADATA,
      engine: "valkey",
      clusterScanSupported: false,
    });
    expect(keydb.compatibility).toEqual({
      ...VALKEY_COMPATIBILITY_METADATA,
      engine: "keydb",
      clusterScanSupported: true,
    });
  });

  it("auto-detects or respects explicit clientType in createValkeyStore", () => {
    const nodeClient = createInMemoryNodeRedisClient();
    const ioClient = createInMemoryIORedisClient();

    expect(createValkeyStore(nodeClient)).toBeInstanceOf(ValkeyStore);
    expect(createValkeyStore(ioClient)).toBeInstanceOf(IOValkeyStore);
    expect(
      createValkeyStore(nodeClient, { clientType: "node-redis", engine: "keydb" }),
    ).toBeInstanceOf(ValkeyStore);
    expect(createValkeyStore(ioClient, { clientType: "ioredis" })).toBeInstanceOf(IOValkeyStore);
  });
});
