# @xlt-token/store-valkey

Framework-agnostic Valkey and KeyDB store implementations for `xlt-token`, built on top of the `@xlt-token/store-redis` RESP protocol compatibility layer.

## Installation

Choose the RESP client used by your application:

```bash
pnpm add @xlt-token/store-valkey redis
# or
pnpm add @xlt-token/store-valkey ioredis
```

## Usage

```ts
import { createXltToken } from "@xlt-token/core";
import { createValkeyStore } from "@xlt-token/store-valkey";
import { createClient } from "redis";

const client = createClient({ url: process.env.VALKEY_URL });
await client.connect();

const xlt = createXltToken({
  store: createValkeyStore(client),
});
```

## Protocol Compatibility

- **Valkey**: 7.2+ / 8.x (RESP2/RESP3)
- **KeyDB**: 6.x (RESP2)
- Uses single-key Lua `EVAL` scripts for `getAndDelete`, `compareAndSet`, `compareAndDelete`, and `touch` rather than relying on `GETDEL` availability, ensuring consistent behavior across Valkey and KeyDB deployments.
