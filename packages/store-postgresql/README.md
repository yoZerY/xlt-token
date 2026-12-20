# @xlt-token/store-postgresql

Framework-agnostic PostgreSQL store implementation for `xlt-token`.

## Installation

```bash
pnpm add @xlt-token/store-postgresql pg
```

## Usage

```ts
import { createXltToken } from "@xlt-token/core";
import { createPostgresStore } from "@xlt-token/store-postgresql";
import { Pool } from "pg";

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const store = createPostgresStore(pool);
await store.ensureSchema();

const xlt = createXltToken({ store });
```

Expired rows are filtered lazily on every read/write operation. Call `store.purgeExpired()` periodically (for example via a cron job) to reclaim disk space.
