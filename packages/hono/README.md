# @xlt-token/hono

Hono edge-runtime adapter for xlt-token. Built on structural `HonoContextLike` interfaces with zero compile-time coupling to Node.js APIs, compatible with Hono v4 across Node.js, Bun, Deno, and Cloudflare Workers.

This adapter requires an explicit `XltInstance` and never reads the global default instance or `StpUtil`, making multiple isolated auth instances safe in the same process or isolate.

## Installation

```bash
pnpm add hono @xlt-token/hono
```

## Token Source Support Matrix

Following the v2.x synchronous Cookie contract (`docs/guide/cookie-contract.md`), the Hono adapter only supports **Header** and **Query** token sources:

| Token Source | `@xlt-token/hono` | Notes |
| --- | --- | --- |
| Header (default) | ✅ | Supports `tokenPrefix` (e.g. `Bearer `) |
| Query | ✅ | Enable with `isReadQuery: true` |
| Cookie | ❌ | Rejected immediately at initialization time |

If an `XltInstance` has `config.isReadCookie: true`, middleware initialization fails fast with:

> `Hono/Elysia adapter only supports Header and Query token sources. Set isReadCookie: false and use Header or Query, or use the NestJS/Express/Fastify adapter for Cookie support.`

## Quick Start

```ts
import { Hono } from 'hono';
import {
  createHonoErrorHandler,
  createXltInstance,
  MemoryStore,
  XltMode,
  xltHonoCheckPermission,
  xltHonoCheckRole,
  xltHonoCheckSafe,
  xltHonoMiddleware,
  type XltHonoVariables,
} from '@xlt-token/hono';

const instance = createXltInstance({
  config: {
    isReadHeader: true,
    isReadCookie: false,
    tokenPrefix: 'Bearer ',
  },
  store: new MemoryStore(),
  stpInterface: {
    getPermissionList: async (loginId) =>
      loginId === '1001' ? ['user:read', 'order:*'] : [],
    getRoleList: async (loginId) => (loginId === '1001' ? ['admin'] : []),
  },
});

const app = new Hono<{ Variables: XltHonoVariables }>();

app.onError(createHonoErrorHandler());

app.use(
  '*',
  xltHonoMiddleware({
    instance,
    ignorePaths: ['/api/auth/login', '/public/*', /^\/health$/],
    policies: [
      { match: '/api/admin', roles: { list: ['admin'], mode: XltMode.AND } },
    ],
  }),
);

app.post('/api/auth/login', async (c) => {
  const token = await instance.stpLogic.login('1001');
  return c.json({ token });
});

app.get('/api/me', (c) => {
  return c.json({
    loginId: c.get('stpLoginId'),
    token: c.get('stpToken'),
  });
});

app.post(
  '/api/orders',
  xltHonoCheckPermission(instance, ['order:create'], XltMode.AND),
  (c) => c.json({ ok: true }),
);

app.delete(
  '/api/users/:id',
  xltHonoCheckRole(instance, ['admin', 'ops'], XltMode.OR),
  (c) => c.json({ ok: true }),
);

app.post('/api/pay', xltHonoCheckSafe(instance, 'pay'), (c) => {
  return c.json({ paid: true });
});

export default app;
```

## Multi-Instance Isolation

Each middleware binds to its own `XltInstance`, allowing user and admin auth domains to coexist in one Hono application without sharing tokens or global state:

```ts
import { Hono } from 'hono';
import {
  createXltInstance,
  MemoryStore,
  xltHonoMiddleware,
  type XltHonoVariables,
} from '@xlt-token/hono';

const userAuth = createXltInstance({
  config: { tokenName: 'x-user-token', tokenPrefix: '', isReadCookie: false },
  store: new MemoryStore(),
});

const adminAuth = createXltInstance({
  config: { tokenName: 'x-admin-token', tokenPrefix: '', isReadCookie: false },
  store: new MemoryStore(),
});

const app = new Hono<{ Variables: XltHonoVariables }>();

app.use('/user/*', xltHonoMiddleware({ instance: userAuth }));
app.use('/admin/*', xltHonoMiddleware({ instance: adminAuth }));

app.get('/user/me', (c) => c.json({ userId: c.get('stpLoginId') }));
app.get('/admin/me', (c) => c.json({ adminId: c.get('stpLoginId') }));
```

## Error Handling

By default, `xltHonoMiddleware` and the granular route middlewares map `XltError` directly into `401` / `403` / `400` JSON responses (`{ statusCode, code, ...details, message }`).

Set `propagateAuthErrors: true` if you prefer delegating all error formatting to `app.onError(createHonoErrorHandler())`:

```ts
app.onError(createHonoErrorHandler());
app.use('*', xltHonoMiddleware({ instance, propagateAuthErrors: true }));
```

## Exports

- `createHonoContext`
- `xltHonoMiddleware`
- `xltHonoCheckLogin`
- `xltHonoCheckPermission`
- `xltHonoCheckRole`
- `xltHonoCheckSafe`
- `mapXltErrorToHono`
- `createHonoErrorHandler`
- `createXltInstance` / `MemoryStore` / `UuidStrategy` / `XltMode` (re-exported from `@xlt-token/core`)

## Documentation

Read the full guide at <https://xiaolangtou.github.io/xlt-token/>.

## License

MIT
