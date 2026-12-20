# @xlt-token/store-mongodb

Framework-agnostic MongoDB store implementation for `xlt-token`.

## Installation

```bash
pnpm add @xlt-token/store-mongodb mongodb
```

## Usage

```ts
import { createXltToken } from "@xlt-token/core";
import { createMongoDbStore, type MongoTokenDocument } from "@xlt-token/store-mongodb";
import { MongoClient } from "mongodb";

const client = new MongoClient(process.env.MONGODB_URI!);
await client.connect();

const collection = client.db("auth").collection<MongoTokenDocument>("xlt_token_entries");
const store = createMongoDbStore(collection);
await store.ensureIndexes();

const xlt = createXltToken({ store });
```

MongoDB TTL indexes expire documents asynchronously (typically within ~60s). `MongoDbStore` enforces strict lazy expiration on every read/write so expired tokens are never accepted before background reaping.
