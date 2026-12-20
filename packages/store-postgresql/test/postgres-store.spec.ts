import { defineStoreContract } from "@xlt-token/store-contract";
import { finiteTtl, keepTtl, persistentTtl } from "@xlt-token/core";
import {
  POSTGRES_STORE_CAPABILITIES,
  PostgresStore,
  createPostgresStore,
  type PostgresQueryClient,
  type PostgresQueryResult,
} from "../src/index.js";

interface StoredRow {
  key: string;
  value: string;
  expires_at: number | null;
}

function sqlLikeToRegExp(likePattern: string): RegExp {
  let regex = "^";
  for (let i = 0; i < likePattern.length; i += 1) {
    const ch = likePattern[i]!;
    if (ch === "\\" && i + 1 < likePattern.length) {
      i += 1;
      regex += escapeRegexChar(likePattern[i]!);
    } else if (ch === "%") {
      regex += ".*";
    } else if (ch === "_") {
      regex += ".";
    } else {
      regex += escapeRegexChar(ch);
    }
  }
  regex += "$";
  return new RegExp(regex);
}

function escapeRegexChar(ch: string): string {
  return ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function createInMemoryPostgresClient() {
  const rows = new Map<string, StoredRow>();
  const queries: Array<{ text: string; values?: readonly unknown[] }> = [];

  const isActive = (row: StoredRow, now: number): boolean =>
    row.expires_at === null || row.expires_at > now;

  const client: PostgresQueryClient = {
    async query<Row = Record<string, unknown>>(
      text: string,
      values: readonly unknown[] = [],
    ): Promise<PostgresQueryResult<Row>> {
      queries.push({ text, values });
      const sql = text.replace(/\s+/g, " ").trim();

      if (sql.startsWith("CREATE TABLE") || sql.startsWith("CREATE INDEX")) {
        return { rows: [], rowCount: 0 };
      }

      // get
      if (sql.startsWith("SELECT value, expires_at FROM")) {
        const [key, now] = values as [string, number];
        const row = rows.get(key);
        if (!row || !isActive(row, now)) return { rows: [], rowCount: 0 };
        return {
          rows: [
            {
              value: row.value,
              expires_at: row.expires_at === null ? null : String(row.expires_at),
            } as unknown as Row,
          ],
          rowCount: 1,
        };
      }

      // scan
      if (sql.startsWith("SELECT key FROM")) {
        const hasCursor = sql.includes("AND key > $2");
        const likePattern = values[0] as string;
        const cursor = hasCursor ? (values[1] as string) : null;
        const now = (hasCursor ? values[2] : values[1]) as number;
        const limit = (hasCursor ? values[3] : values[2]) as number;
        const matcher = sqlLikeToRegExp(likePattern);

        const matched = [...rows.values()]
          .filter((row) => isActive(row, now) && matcher.test(row.key))
          .filter((row) => (cursor === null ? true : row.key > cursor))
          .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
          .slice(0, limit)
          .map((row) => ({ key: row.key }) as unknown as Row);

        return { rows: matched, rowCount: matched.length };
      }

      // setIfAbsent
      if (sql.startsWith("INSERT INTO") && sql.includes("RETURNING key")) {
        const [key, value, expiresAt, now] = values as [string, string, number | null, number];
        const existing = rows.get(key);
        if (existing && isActive(existing, now)) {
          return { rows: [], rowCount: 0 };
        }
        rows.set(key, { key, value, expires_at: expiresAt });
        return { rows: [{ key } as unknown as Row], rowCount: 1 };
      }

      // set
      if (sql.startsWith("INSERT INTO")) {
        const [key, value, expiresAt] = values as [string, string, number | null];
        rows.set(key, { key, value, expires_at: expiresAt });
        return { rows: [], rowCount: 1 };
      }

      // getAndDelete
      if (sql.startsWith("DELETE FROM") && sql.includes("RETURNING value, expires_at")) {
        const [key, now] = values as [string, number];
        const row = rows.get(key);
        if (!row || !isActive(row, now)) return { rows: [], rowCount: 0 };
        rows.delete(key);
        return {
          rows: [
            {
              value: row.value,
              expires_at: row.expires_at === null ? null : String(row.expires_at),
            } as unknown as Row,
          ],
          rowCount: 1,
        };
      }

      // compareAndDelete
      if (sql.startsWith("DELETE FROM") && sql.includes("AND value = $2")) {
        const [key, expectedValue, now] = values as [string, string, number];
        const row = rows.get(key);
        if (!row || !isActive(row, now) || row.value !== expectedValue) {
          return { rows: [], rowCount: 0 };
        }
        rows.delete(key);
        return { rows: [{ key } as unknown as Row], rowCount: 1 };
      }

      // touch with finiteTtl(0)
      if (sql.startsWith("DELETE FROM") && sql.includes("RETURNING key")) {
        const [key, now] = values as [string, number];
        const row = rows.get(key);
        if (!row || !isActive(row, now)) return { rows: [], rowCount: 0 };
        rows.delete(key);
        return { rows: [{ key } as unknown as Row], rowCount: 1 };
      }

      // purgeExpired
      if (sql.startsWith("DELETE FROM") && sql.includes("expires_at <= $1")) {
        const [now] = values as [number];
        let deleted = 0;
        for (const [key, row] of rows) {
          if (row.expires_at !== null && row.expires_at <= now) {
            rows.delete(key);
            deleted += 1;
          }
        }
        return { rows: [], rowCount: deleted };
      }

      // delete
      if (sql.startsWith("DELETE FROM")) {
        const [key] = values as [string];
        const deleted = rows.delete(key) ? 1 : 0;
        return { rows: [], rowCount: deleted };
      }

      // compareAndSet (keep ttl)
      if (sql.startsWith("UPDATE") && sql.includes("SET value = $2 WHERE")) {
        const [key, nextValue, expectedValue, now] = values as [string, string, string, number];
        const row = rows.get(key);
        if (!row || !isActive(row, now) || row.value !== expectedValue) {
          return { rows: [], rowCount: 0 };
        }
        rows.set(key, { ...row, value: nextValue });
        return { rows: [{ key } as unknown as Row], rowCount: 1 };
      }

      // compareAndSet (update ttl)
      if (sql.startsWith("UPDATE") && sql.includes("SET value = $2, expires_at = $3")) {
        const [key, nextValue, expiresAt, expectedValue, now] = values as [
          string,
          string,
          number | null,
          string,
          number,
        ];
        const row = rows.get(key);
        if (!row || !isActive(row, now) || row.value !== expectedValue) {
          return { rows: [], rowCount: 0 };
        }
        rows.set(key, { key, value: nextValue, expires_at: expiresAt });
        return { rows: [{ key } as unknown as Row], rowCount: 1 };
      }

      // touch
      if (sql.startsWith("UPDATE") && sql.includes("SET expires_at = $2")) {
        const [key, expiresAt, now] = values as [string, number | null, number];
        const row = rows.get(key);
        if (!row || !isActive(row, now)) {
          return { rows: [], rowCount: 0 };
        }
        rows.set(key, { ...row, expires_at: expiresAt });
        return { rows: [{ key } as unknown as Row], rowCount: 1 };
      }

      throw new Error(`Unsupported mock SQL: ${sql}`);
    },
  };

  return { client, rows, queries };
}

describe("PostgresStore", () => {
  defineStoreContract("PostgresStore", () => {
    const { client } = createInMemoryPostgresClient();
    return createPostgresStore(client);
  });

  it("declares accurate capabilities", () => {
    const { client } = createInMemoryPostgresClient();
    const store = createPostgresStore(client);
    expect(store.capabilities).toEqual(POSTGRES_STORE_CAPABILITIES);
    expect(store.capabilities).toEqual({
      atomicConsume: true,
      ttl: "lazy",
      scan: "cursor",
      batch: false,
      transaction: true,
    });
  });

  it("creates table and partial index in ensureSchema", async () => {
    const { client, queries } = createInMemoryPostgresClient();
    const store = new PostgresStore(client, { tableName: "auth.token_entries" });

    await store.ensureSchema();

    expect(queries).toHaveLength(2);
    expect(queries[0]!.text).toContain('CREATE TABLE IF NOT EXISTS "auth"."token_entries"');
    expect(queries[0]!.text).toContain("key TEXT PRIMARY KEY");
    expect(queries[1]!.text).toContain(
      'CREATE INDEX IF NOT EXISTS "idx_auth_token_entries_expires_at"',
    );
  });

  it("rejects invalid table names to prevent SQL injection", () => {
    const { client } = createInMemoryPostgresClient();
    expect(() => new PostgresStore(client, { tableName: "xlt_entries; DROP TABLE users" })).toThrow(
      /Invalid PostgreSQL table name/,
    );
  });

  it("handles lazy expiration, setIfAbsent overwrite on expired key, and purgeExpired", async () => {
    let now = 1_700_000_000_000;
    const { client, rows } = createInMemoryPostgresClient();
    const store = createPostgresStore(client, { now: () => now });

    await store.set("k1", "v1", finiteTtl(10));
    await store.set("k2", "v2", persistentTtl());
    await expect(store.get("k1")).resolves.toEqual({ value: "v1", expiresAt: now + 10_000 });

    // 推进时间超过 10s
    now += 15_000;
    await expect(store.get("k1")).resolves.toBeNull();
    await expect(store.getAndDelete("k1")).resolves.toBeNull();
    await expect(store.compareAndSet("k1", "v1", "v3", keepTtl())).resolves.toBe(false);
    await expect(store.touch("k1", finiteTtl(30))).resolves.toBe(false);

    // 过期 key 允许被 setIfAbsent 重新占领
    await expect(store.setIfAbsent("k1", "v-new", finiteTtl(30))).resolves.toBe(true);
    await expect(store.get("k1")).resolves.toEqual({ value: "v-new", expiresAt: now + 30_000 });

    // 再写入一个即将过期的 key 并测试 purgeExpired
    await store.set("k3", "v3", finiteTtl(5));
    now += 6_000;
    expect(rows.has("k3")).toBe(true);
    await expect(store.purgeExpired()).resolves.toBe(1);
    expect(rows.has("k3")).toBe(false);
    expect(rows.has("k2")).toBe(true);
  });

  it("handles finiteTtl(0) deletion semantics for set, compareAndSet, and touch", async () => {
    const { client } = createInMemoryPostgresClient();
    const store = createPostgresStore(client);

    await store.set("k1", "v1", persistentTtl());
    await store.set("k1", "v2", finiteTtl(0));
    await expect(store.get("k1")).resolves.toBeNull();

    await store.set("k2", "v1", persistentTtl());
    await expect(store.compareAndSet("k2", "v1", "v2", finiteTtl(0))).resolves.toBe(true);
    await expect(store.get("k2")).resolves.toBeNull();

    await store.set("k3", "v1", persistentTtl());
    await expect(store.touch("k3", finiteTtl(0))).resolves.toBe(true);
    await expect(store.get("k3")).resolves.toBeNull();
  });

  it("supports compareAndSet with finite and persistent ttl updates", async () => {
    const now = 1_700_000_000_000;
    const { client } = createInMemoryPostgresClient();
    const store = createPostgresStore(client, { now: () => now });

    await store.set("k1", "v1", persistentTtl());
    await expect(store.compareAndSet("k1", "v1", "v2", finiteTtl(60))).resolves.toBe(true);
    await expect(store.get("k1")).resolves.toEqual({ value: "v2", expiresAt: now + 60_000 });

    await expect(store.compareAndSet("k1", "v2", "v3", persistentTtl())).resolves.toBe(true);
    await expect(store.get("k1")).resolves.toEqual({ value: "v3", expiresAt: null });
  });
});
