import type {
  StoreCapabilities,
  StoreEntry,
  StoreScanOptions,
  StoreScanResult,
  StoreTtl,
  StoreTtlUpdate,
  XltTokenStore,
} from "@xlt-token/core";

export interface MongoTokenDocument {
  _id: string;
  value: string;
  expiresAt: Date | number | null;
}

export type MongoModifyResult = MongoTokenDocument | { value?: MongoTokenDocument | null } | null;

export interface MongoFindCursorLike<T = MongoTokenDocument> {
  sort(sort: Record<string, 1 | -1>): MongoFindCursorLike<T>;
  limit(value: number): MongoFindCursorLike<T>;
  toArray(): Promise<T[]>;
}

export interface MongoCollectionLike {
  findOne(filter: Record<string, unknown>): Promise<MongoTokenDocument | null>;
  findOneAndDelete(filter: Record<string, unknown>): Promise<MongoModifyResult>;
  findOneAndUpdate(
    filter: Record<string, unknown>,
    update: Record<string, unknown>,
    options?: Record<string, unknown>,
  ): Promise<MongoModifyResult>;
  insertOne(doc: MongoTokenDocument): Promise<{ acknowledged?: boolean }>;
  updateOne(
    filter: Record<string, unknown>,
    update: Record<string, unknown>,
    options?: Record<string, unknown>,
  ): Promise<{ matchedCount: number; modifiedCount?: number; upsertedCount?: number }>;
  deleteOne(filter: Record<string, unknown>): Promise<{ deletedCount: number }>;
  deleteMany?(filter: Record<string, unknown>): Promise<{ deletedCount: number }>;
  find(
    filter: Record<string, unknown>,
    options?: Record<string, unknown>,
  ): MongoFindCursorLike<MongoTokenDocument>;
  createIndex?(
    indexSpec: Record<string, 1 | -1>,
    options?: Record<string, unknown>,
  ): Promise<string>;
}

export interface MongoDbStoreOptions {
  /** 时间源，默认 Date.now */
  now?: () => number;
}

export const MONGODB_STORE_CAPABILITIES: StoreCapabilities = Object.freeze({
  atomicConsume: true,
  ttl: "ttl-index",
  scan: "cursor",
  batch: false,
  transaction: false,
});

export class MongoDbStore implements XltTokenStore {
  readonly capabilities: StoreCapabilities = MONGODB_STORE_CAPABILITIES;

  private readonly now: () => number;

  constructor(
    private readonly collection: MongoCollectionLike,
    options: MongoDbStoreOptions = {},
  ) {
    this.now = options.now ?? (() => Date.now());
  }

  async ensureIndexes(): Promise<string> {
    if (typeof this.collection.createIndex !== "function") {
      throw new Error(
        "MongoCollectionLike.createIndex is not implemented on the provided collection",
      );
    }
    return this.collection.createIndex(
      { expiresAt: 1 },
      { expireAfterSeconds: 0, name: "xlt_token_expires_at_ttl" },
    );
  }

  async purgeExpired(): Promise<number> {
    if (typeof this.collection.deleteMany !== "function") {
      throw new Error(
        "MongoCollectionLike.deleteMany is not implemented on the provided collection",
      );
    }
    const nowDate = new Date(this.now());
    const result = await this.collection.deleteMany({
      expiresAt: { $ne: null, $lte: nowDate },
    });
    return result.deletedCount;
  }

  async get(key: string): Promise<StoreEntry | null> {
    const nowMs = this.now();
    const doc = await this.collection.findOne({
      _id: key,
      ...activeFilter(nowMs),
    });
    if (!doc) return null;
    return toActiveStoreEntry(doc, nowMs);
  }

  async set(key: string, value: string, ttl: StoreTtl): Promise<void> {
    if (ttl.kind === "finite" && ttl.seconds === 0) {
      await this.delete(key);
      return;
    }

    const expiresAt = computeExpiresAtDate(ttl, this.now());
    await this.collection.updateOne({ _id: key }, { $set: { value, expiresAt } }, { upsert: true });
  }

  async delete(key: string): Promise<void> {
    await this.collection.deleteOne({ _id: key });
  }

  async getAndDelete(key: string): Promise<StoreEntry | null> {
    const nowMs = this.now();
    const raw = await this.collection.findOneAndDelete({
      _id: key,
      ...activeFilter(nowMs),
    });
    const doc = unwrapDocument(raw);
    if (!doc) return null;
    return toActiveStoreEntry(doc, nowMs);
  }

  async setIfAbsent(key: string, value: string, ttl: StoreTtl): Promise<boolean> {
    const nowMs = this.now();
    const expiresAt = computeExpiresAtDate(ttl, nowMs);
    try {
      await this.collection.insertOne({ _id: key, value, expiresAt });
      return true;
    } catch (error) {
      if (!isDuplicateKeyError(error)) {
        throw error;
      }
      const nowDate = new Date(nowMs);
      const replaced = await this.collection.updateOne(
        { _id: key, expiresAt: { $ne: null, $lte: nowDate } },
        { $set: { value, expiresAt } },
      );
      return replaced.matchedCount > 0;
    }
  }

  async compareAndSet(
    key: string,
    expectedValue: string,
    nextValue: string,
    ttl: StoreTtlUpdate,
  ): Promise<boolean> {
    if (ttl.kind === "finite" && ttl.seconds === 0) {
      return this.compareAndDelete(key, expectedValue);
    }

    const nowMs = this.now();
    const update =
      ttl.kind === "keep"
        ? { $set: { value: nextValue } }
        : { $set: { value: nextValue, expiresAt: computeExpiresAtDate(ttl, nowMs) } };

    const raw = await this.collection.findOneAndUpdate(
      { _id: key, value: expectedValue, ...activeFilter(nowMs) },
      update,
      { returnDocument: "after" },
    );
    return unwrapDocument(raw) !== null;
  }

  async compareAndDelete(key: string, expectedValue: string): Promise<boolean> {
    const nowMs = this.now();
    const result = await this.collection.deleteOne({
      _id: key,
      value: expectedValue,
      ...activeFilter(nowMs),
    });
    return result.deletedCount > 0;
  }

  async touch(key: string, ttl: StoreTtl): Promise<boolean> {
    const nowMs = this.now();
    if (ttl.kind === "finite" && ttl.seconds === 0) {
      const result = await this.collection.deleteOne({
        _id: key,
        ...activeFilter(nowMs),
      });
      return result.deletedCount > 0;
    }

    const expiresAt = computeExpiresAtDate(ttl, nowMs);
    const result = await this.collection.updateOne(
      { _id: key, ...activeFilter(nowMs) },
      { $set: { expiresAt } },
    );
    return result.matchedCount > 0;
  }

  async scan(pattern: string, options: StoreScanOptions = {}): Promise<StoreScanResult> {
    const nowMs = this.now();
    const count = Math.max(1, options.count ?? 100);
    const regex = globToRegExp(pattern);

    const idFilter: Record<string, unknown> = options.cursor
      ? { $regex: regex, $gt: options.cursor }
      : { $regex: regex };

    const docs = await this.collection
      .find({ _id: idFilter, ...activeFilter(nowMs) })
      .sort({ _id: 1 })
      .limit(count + 1)
      .toArray();

    const hasMore = docs.length > count;
    const keys = (hasMore ? docs.slice(0, count) : docs).map((doc) => doc._id);
    return {
      keys,
      cursor: hasMore ? (keys[keys.length - 1] ?? null) : null,
    };
  }
}

export function createMongoDbStore(
  collection: MongoCollectionLike,
  options?: MongoDbStoreOptions,
): MongoDbStore {
  return new MongoDbStore(collection, options);
}

function activeFilter(nowMs: number): Record<string, unknown> {
  return {
    $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date(nowMs) } }],
  };
}

function computeExpiresAtDate(ttl: StoreTtl, nowMs: number): Date | null {
  return ttl.kind === "persistent" ? null : new Date(nowMs + ttl.seconds * 1000);
}

function toExpiresAtMs(expiresAt: Date | number | null | undefined): number | null {
  if (expiresAt === null || expiresAt === undefined) return null;
  return expiresAt instanceof Date ? expiresAt.getTime() : expiresAt;
}

function toActiveStoreEntry(doc: MongoTokenDocument, nowMs: number): StoreEntry | null {
  const expiresAt = toExpiresAtMs(doc.expiresAt);
  if (expiresAt !== null && expiresAt <= nowMs) return null;
  return { value: doc.value, expiresAt };
}

function unwrapDocument(result: MongoModifyResult | undefined): MongoTokenDocument | null {
  if (!result) return null;
  if ("_id" in result && typeof result._id === "string") {
    return result as MongoTokenDocument;
  }
  if ("value" in result && result.value && typeof result.value === "object") {
    return result.value;
  }
  return null;
}

function isDuplicateKeyError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as { code?: unknown }).code;
  if (code === 11000) return true;
  const message = (error as { message?: unknown }).message;
  return typeof message === "string" && /E11000|duplicate key/i.test(message);
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`);
}
