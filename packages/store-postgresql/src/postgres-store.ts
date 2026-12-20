import type {
  StoreCapabilities,
  StoreEntry,
  StoreScanOptions,
  StoreScanResult,
  StoreTtl,
  StoreTtlUpdate,
  XltTokenStore,
} from "@xlt-token/core";

export interface PostgresQueryResult<Row = Record<string, unknown>> {
  rows: Row[];
  rowCount?: number | null;
}

export interface PostgresQueryClient {
  query<Row = Record<string, unknown>>(
    text: string,
    values?: readonly unknown[],
  ): Promise<PostgresQueryResult<Row>>;
}

export interface PostgresStoreOptions {
  /** 表名，默认 "xlt_token_entries"（支持 schema.table 格式） */
  tableName?: string;
  /** 时间源，默认 Date.now */
  now?: () => number;
}

interface EntryRow {
  value: string;
  expires_at: string | number | null;
}

interface KeyRow {
  key: string;
}

const VALID_TABLE_NAME = /^[a-zA-Z_][a-zA-Z0-9_]*(\.[a-zA-Z_][a-zA-Z0-9_]*)?$/;

export const POSTGRES_STORE_CAPABILITIES: StoreCapabilities = Object.freeze({
  atomicConsume: true,
  ttl: "lazy",
  scan: "cursor",
  batch: false,
  transaction: true,
});

export class PostgresStore implements XltTokenStore {
  readonly capabilities: StoreCapabilities = POSTGRES_STORE_CAPABILITIES;

  private readonly quotedTable: string;
  private readonly quotedExpiresIndex: string;
  private readonly now: () => number;

  constructor(
    private readonly client: PostgresQueryClient,
    options: PostgresStoreOptions = {},
  ) {
    const rawTable = options.tableName ?? "xlt_token_entries";
    if (!VALID_TABLE_NAME.test(rawTable)) {
      throw new Error(`Invalid PostgreSQL table name: "${rawTable}"`);
    }
    this.quotedTable = rawTable
      .split(".")
      .map((segment) => `"${segment}"`)
      .join(".");
    this.quotedExpiresIndex = `"idx_${rawTable.replace(/\./g, "_")}_expires_at"`;
    this.now = options.now ?? (() => Date.now());
  }

  async ensureSchema(): Promise<void> {
    await this.client.query(
      `CREATE TABLE IF NOT EXISTS ${this.quotedTable} (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  expires_at BIGINT NULL
)`,
    );
    await this.client.query(
      `CREATE INDEX IF NOT EXISTS ${this.quotedExpiresIndex} ON ${this.quotedTable} (expires_at) WHERE expires_at IS NOT NULL`,
    );
  }

  async purgeExpired(): Promise<number> {
    const result = await this.client.query(
      `DELETE FROM ${this.quotedTable} WHERE expires_at IS NOT NULL AND expires_at <= $1`,
      [this.now()],
    );
    return result.rowCount ?? result.rows.length;
  }

  async get(key: string): Promise<StoreEntry | null> {
    const result = await this.client.query<EntryRow>(
      `SELECT value, expires_at FROM ${this.quotedTable} WHERE key = $1 AND (expires_at IS NULL OR expires_at > $2)`,
      [key, this.now()],
    );
    const row = result.rows[0];
    return row ? toStoreEntry(row) : null;
  }

  async set(key: string, value: string, ttl: StoreTtl): Promise<void> {
    if (ttl.kind === "finite" && ttl.seconds === 0) {
      await this.delete(key);
      return;
    }

    const expiresAt = computeExpiresAt(ttl, this.now());
    await this.client.query(
      `INSERT INTO ${this.quotedTable} (key, value, expires_at)
VALUES ($1, $2, $3)
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, expires_at = EXCLUDED.expires_at`,
      [key, value, expiresAt],
    );
  }

  async delete(key: string): Promise<void> {
    await this.client.query(`DELETE FROM ${this.quotedTable} WHERE key = $1`, [key]);
  }

  async getAndDelete(key: string): Promise<StoreEntry | null> {
    const result = await this.client.query<EntryRow>(
      `DELETE FROM ${this.quotedTable} WHERE key = $1 AND (expires_at IS NULL OR expires_at > $2) RETURNING value, expires_at`,
      [key, this.now()],
    );
    const row = result.rows[0];
    return row ? toStoreEntry(row) : null;
  }

  async setIfAbsent(key: string, value: string, ttl: StoreTtl): Promise<boolean> {
    const now = this.now();
    const expiresAt = computeExpiresAt(ttl, now);
    const result = await this.client.query<KeyRow>(
      `INSERT INTO ${this.quotedTable} (key, value, expires_at)
VALUES ($1, $2, $3)
ON CONFLICT (key) DO UPDATE
  SET value = EXCLUDED.value, expires_at = EXCLUDED.expires_at
  WHERE ${this.quotedTable}.expires_at IS NOT NULL AND ${this.quotedTable}.expires_at <= $4
RETURNING key`,
      [key, value, expiresAt, now],
    );
    return result.rows.length > 0;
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

    const now = this.now();
    if (ttl.kind === "keep") {
      const result = await this.client.query<KeyRow>(
        `UPDATE ${this.quotedTable}
SET value = $2
WHERE key = $1 AND value = $3 AND (expires_at IS NULL OR expires_at > $4)
RETURNING key`,
        [key, nextValue, expectedValue, now],
      );
      return result.rows.length > 0;
    }

    const expiresAt = computeExpiresAt(ttl, now);
    const result = await this.client.query<KeyRow>(
      `UPDATE ${this.quotedTable}
SET value = $2, expires_at = $3
WHERE key = $1 AND value = $4 AND (expires_at IS NULL OR expires_at > $5)
RETURNING key`,
      [key, nextValue, expiresAt, expectedValue, now],
    );
    return result.rows.length > 0;
  }

  async compareAndDelete(key: string, expectedValue: string): Promise<boolean> {
    const result = await this.client.query<KeyRow>(
      `DELETE FROM ${this.quotedTable}
WHERE key = $1 AND value = $2 AND (expires_at IS NULL OR expires_at > $3)
RETURNING key`,
      [key, expectedValue, this.now()],
    );
    return result.rows.length > 0;
  }

  async touch(key: string, ttl: StoreTtl): Promise<boolean> {
    const now = this.now();
    if (ttl.kind === "finite" && ttl.seconds === 0) {
      const result = await this.client.query<KeyRow>(
        `DELETE FROM ${this.quotedTable}
WHERE key = $1 AND (expires_at IS NULL OR expires_at > $2)
RETURNING key`,
        [key, now],
      );
      return result.rows.length > 0;
    }

    const expiresAt = computeExpiresAt(ttl, now);
    const result = await this.client.query<KeyRow>(
      `UPDATE ${this.quotedTable}
SET expires_at = $2
WHERE key = $1 AND (expires_at IS NULL OR expires_at > $3)
RETURNING key`,
      [key, expiresAt, now],
    );
    return result.rows.length > 0;
  }

  async scan(pattern: string, options: StoreScanOptions = {}): Promise<StoreScanResult> {
    const likePattern = globToSqlLike(pattern);
    const count = Math.max(1, options.count ?? 100);
    const now = this.now();

    const result = options.cursor
      ? await this.client.query<KeyRow>(
          `SELECT key FROM ${this.quotedTable}
WHERE key LIKE $1 ESCAPE '\\' AND key > $2 AND (expires_at IS NULL OR expires_at > $3)
ORDER BY key ASC
LIMIT $4`,
          [likePattern, options.cursor, now, count + 1],
        )
      : await this.client.query<KeyRow>(
          `SELECT key FROM ${this.quotedTable}
WHERE key LIKE $1 ESCAPE '\\' AND (expires_at IS NULL OR expires_at > $2)
ORDER BY key ASC
LIMIT $3`,
          [likePattern, now, count + 1],
        );

    const hasMore = result.rows.length > count;
    const keys = (hasMore ? result.rows.slice(0, count) : result.rows).map((row) => row.key);
    return {
      keys,
      cursor: hasMore ? (keys[keys.length - 1] ?? null) : null,
    };
  }
}

export function createPostgresStore(
  client: PostgresQueryClient,
  options?: PostgresStoreOptions,
): PostgresStore {
  return new PostgresStore(client, options);
}

function computeExpiresAt(ttl: StoreTtl, now: number): number | null {
  return ttl.kind === "persistent" ? null : now + ttl.seconds * 1000;
}

function toStoreEntry(row: EntryRow): StoreEntry {
  return {
    value: row.value,
    expiresAt:
      row.expires_at === null || row.expires_at === undefined ? null : Number(row.expires_at),
  };
}

function globToSqlLike(pattern: string): string {
  let out = "";
  for (const ch of pattern) {
    if (ch === "\\" || ch === "%" || ch === "_") {
      out += `\\${ch}`;
    } else if (ch === "*") {
      out += "%";
    } else if (ch === "?") {
      out += "_";
    } else {
      out += ch;
    }
  }
  return out;
}
