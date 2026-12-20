import { defineStoreContract } from "@xlt-token/store-contract";
import { finiteTtl, keepTtl, persistentTtl } from "@xlt-token/core";
import {
  MONGODB_STORE_CAPABILITIES,
  MongoDbStore,
  createMongoDbStore,
  type MongoCollectionLike,
  type MongoFindCursorLike,
  type MongoTokenDocument,
} from "../src/index.js";

function toMillis(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number") return value;
  return null;
}

function matchesField(actual: unknown, condition: unknown): boolean {
  if (
    condition === null ||
    typeof condition !== "object" ||
    condition instanceof Date ||
    condition instanceof RegExp
  ) {
    if (condition instanceof Date) {
      return toMillis(actual) === condition.getTime();
    }
    return actual === condition;
  }

  const ops = condition as Record<string, unknown>;
  for (const [op, expected] of Object.entries(ops)) {
    if (op === "$gt") {
      if (typeof expected === "string") {
        if (typeof actual !== "string" || !(actual > expected)) return false;
      } else {
        const a = toMillis(actual);
        const e = toMillis(expected);
        if (a === null || e === null || !(a > e)) return false;
      }
    } else if (op === "$lte") {
      const a = toMillis(actual);
      const e = toMillis(expected);
      if (a === null || e === null || !(a <= e)) return false;
    } else if (op === "$ne") {
      if (actual === expected) return false;
    } else if (op === "$regex") {
      const regex = expected instanceof RegExp ? expected : new RegExp(String(expected));
      if (typeof actual !== "string" || !regex.test(actual)) return false;
    } else {
      throw new Error(`Unsupported mock Mongo operator: ${op}`);
    }
  }
  return true;
}

function matchesFilter(doc: MongoTokenDocument, filter: Record<string, unknown>): boolean {
  for (const [key, condition] of Object.entries(filter)) {
    if (key === "$or") {
      const clauses = condition as Array<Record<string, unknown>>;
      if (!clauses.some((clause) => matchesFilter(doc, clause))) return false;
      continue;
    }
    const actual = (doc as unknown as Record<string, unknown>)[key];
    if (!matchesField(actual, condition)) return false;
  }
  return true;
}

function createInMemoryMongoCollection(options: { v5ModifyResult?: boolean } = {}) {
  const docs = new Map<string, MongoTokenDocument>();
  const indexes: Array<{ spec: Record<string, 1 | -1>; options?: Record<string, unknown> }> = [];

  const wrapModify = (doc: MongoTokenDocument | null) =>
    options.v5ModifyResult ? { value: doc } : doc;

  const collection: MongoCollectionLike = {
    async findOne(filter) {
      for (const doc of docs.values()) {
        if (matchesFilter(doc, filter)) return { ...doc };
      }
      return null;
    },

    async findOneAndDelete(filter) {
      for (const [id, doc] of docs) {
        if (matchesFilter(doc, filter)) {
          docs.delete(id);
          return wrapModify({ ...doc });
        }
      }
      return wrapModify(null);
    },

    async findOneAndUpdate(filter, update) {
      for (const [id, doc] of docs) {
        if (matchesFilter(doc, filter)) {
          const setFields = (update.$set ?? {}) as Partial<MongoTokenDocument>;
          const updated: MongoTokenDocument = { ...doc, ...setFields };
          docs.set(id, updated);
          return wrapModify({ ...updated });
        }
      }
      return wrapModify(null);
    },

    async insertOne(doc) {
      if (docs.has(doc._id)) {
        const err = new Error(`E11000 duplicate key error collection: ${doc._id}`) as Error & {
          code: number;
        };
        err.code = 11000;
        throw err;
      }
      docs.set(doc._id, { ...doc });
      return { acknowledged: true };
    },

    async updateOne(filter, update, opts) {
      const setFields = (update.$set ?? {}) as Partial<MongoTokenDocument>;
      for (const [id, doc] of docs) {
        if (matchesFilter(doc, filter)) {
          docs.set(id, { ...doc, ...setFields });
          return { matchedCount: 1, modifiedCount: 1 };
        }
      }
      if (opts?.upsert && typeof filter._id === "string") {
        docs.set(filter._id, {
          _id: filter._id,
          value: setFields.value ?? "",
          expiresAt: setFields.expiresAt ?? null,
        });
        return { matchedCount: 0, modifiedCount: 0, upsertedCount: 1 };
      }
      return { matchedCount: 0, modifiedCount: 0 };
    },

    async deleteOne(filter) {
      for (const [id, doc] of docs) {
        if (matchesFilter(doc, filter)) {
          docs.delete(id);
          return { deletedCount: 1 };
        }
      }
      return { deletedCount: 0 };
    },

    async deleteMany(filter) {
      let deletedCount = 0;
      for (const [id, doc] of docs) {
        if (matchesFilter(doc, filter)) {
          docs.delete(id);
          deletedCount += 1;
        }
      }
      return { deletedCount };
    },

    find(filter) {
      let sortDir: 1 | -1 = 1;
      let limitCount = Number.POSITIVE_INFINITY;
      const cursor: MongoFindCursorLike<MongoTokenDocument> = {
        sort(spec) {
          sortDir = spec._id ?? 1;
          return cursor;
        },
        limit(value) {
          limitCount = value;
          return cursor;
        },
        async toArray() {
          const matched = [...docs.values()]
            .filter((doc) => matchesFilter(doc, filter))
            .sort((a, b) => {
              const cmp = a._id < b._id ? -1 : a._id > b._id ? 1 : 0;
              return sortDir === 1 ? cmp : -cmp;
            });
          return matched.slice(0, limitCount).map((doc) => ({ ...doc }));
        },
      };
      return cursor;
    },

    async createIndex(spec, opts) {
      indexes.push({ spec, options: opts });
      return String(opts?.name ?? "expiresAt_1");
    },
  };

  return { collection, docs, indexes };
}

describe("MongoDbStore", () => {
  defineStoreContract("MongoDbStore", () => {
    const { collection } = createInMemoryMongoCollection();
    return createMongoDbStore(collection);
  });

  it("declares accurate capabilities", () => {
    const { collection } = createInMemoryMongoCollection();
    const store = createMongoDbStore(collection);
    expect(store.capabilities).toEqual(MONGODB_STORE_CAPABILITIES);
    expect(store.capabilities).toEqual({
      atomicConsume: true,
      ttl: "ttl-index",
      scan: "cursor",
      batch: false,
      transaction: false,
    });
  });

  it("creates TTL index via ensureIndexes", async () => {
    const { collection, indexes } = createInMemoryMongoCollection();
    const store = new MongoDbStore(collection);

    const indexName = await store.ensureIndexes();
    expect(indexName).toBe("xlt_token_expires_at_ttl");
    expect(indexes).toEqual([
      {
        spec: { expiresAt: 1 },
        options: { expireAfterSeconds: 0, name: "xlt_token_expires_at_ttl" },
      },
    ]);
  });

  it("supports MongoDB v5 ModifyResult ({ value }) shape", async () => {
    const { collection } = createInMemoryMongoCollection({ v5ModifyResult: true });
    const store = createMongoDbStore(collection);

    await store.set("k1", "v1", persistentTtl());
    await expect(store.compareAndSet("k1", "v1", "v2", keepTtl())).resolves.toBe(true);
    await expect(store.getAndDelete("k1")).resolves.toEqual({ value: "v2", expiresAt: null });
    await expect(store.getAndDelete("k1")).resolves.toBeNull();
  });

  it("handles lazy expiration for Date and numeric expiresAt and supports purgeExpired", async () => {
    let now = 1_700_000_000_000;
    const { collection, docs } = createInMemoryMongoCollection();
    const store = createMongoDbStore(collection, { now: () => now });

    await store.set("k1", "v1", finiteTtl(10));
    // 写入一条毫秒数 expiresAt 文档验证兼容读取
    docs.set("k-num", { _id: "k-num", value: "v-num", expiresAt: now + 20_000 });
    await expect(store.get("k-num")).resolves.toEqual({ value: "v-num", expiresAt: now + 20_000 });

    now += 15_000;
    await expect(store.get("k1")).resolves.toBeNull();
    await expect(store.getAndDelete("k1")).resolves.toBeNull();
    await expect(store.compareAndSet("k1", "v1", "v2", keepTtl())).resolves.toBe(false);
    await expect(store.touch("k1", finiteTtl(30))).resolves.toBe(false);

    // 过期文档允许被 setIfAbsent 接管
    await expect(store.setIfAbsent("k1", "v-new", finiteTtl(60))).resolves.toBe(true);
    await expect(store.get("k1")).resolves.toEqual({ value: "v-new", expiresAt: now + 60_000 });

    // k-num 再过 10 秒过期，验证 purgeExpired
    now += 10_000;
    await expect(store.purgeExpired()).resolves.toBe(1);
    expect(docs.has("k-num")).toBe(false);
  });

  it("handles finiteTtl(0) deletion semantics and rethrows non-duplicate insert errors", async () => {
    const { collection } = createInMemoryMongoCollection();
    const store = createMongoDbStore(collection);

    await store.set("k1", "v1", persistentTtl());
    await store.set("k1", "v2", finiteTtl(0));
    await expect(store.get("k1")).resolves.toBeNull();

    await store.set("k2", "v1", persistentTtl());
    await expect(store.compareAndSet("k2", "v1", "v2", finiteTtl(0))).resolves.toBe(true);
    await expect(store.get("k2")).resolves.toBeNull();

    await store.set("k3", "v1", persistentTtl());
    await expect(store.touch("k3", finiteTtl(0))).resolves.toBe(true);
    await expect(store.get("k3")).resolves.toBeNull();

    const failingCollection: MongoCollectionLike = {
      ...collection,
      insertOne: async () => {
        throw new Error("connection lost");
      },
    };
    const failingStore = createMongoDbStore(failingCollection);
    await expect(failingStore.setIfAbsent("k4", "v4", persistentTtl())).rejects.toThrow(
      /connection lost/,
    );
  });
});
