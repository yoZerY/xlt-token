---
title: Hono 边缘运行时适配器
description: 在 Hono（Node、Bun、Deno、Cloudflare Workers）中使用 @xlt-token/hono，基于显式 XltInstance 与 Header/Query Token 来源完成鉴权。
---

# Hono 完整指南

`@xlt-token/hono` 是面向 Hono v4 的框架无关边缘运行时适配器。它保持零 Node.js 内置模块依赖与零框架编译期强耦合，适用于 Node.js、Bun、Deno 与 Cloudflare Workers。

## 安装

```bash
pnpm add hono @xlt-token/core @xlt-token/hono
```

## Token 来源支持矩阵（v2.x Cookie 契约）

依据 [Cookie 契约决策](/guide/cookie-contract)，v2.x 中 `HttpCookies.get` 为同步接口，而 Hono 完整 Cookie 能力依赖异步流程，因此 `@xlt-token/hono` 只支持 Header 与 Query：

| Token 来源 | 支持状态 | 说明 |
| --- | --- | --- |
| Header（默认） | ✅ | 推荐，支持 `Authorization: Bearer <token>` |
| Query | ✅ | 开启 `isReadQuery: true` 即可 |
| Cookie | ❌ | 初始化期检测到 `isReadCookie: true` 立即抛出 `CONFIG_INVALID`（400） |

若你的应用需要 Cookie 鉴权，请使用 NestJS、Express 或 Fastify 适配器。

## 快速上手

```ts
import { Hono } from 'hono';
import { createXltInstance, MemoryStore, XltMode } from '@xlt-token/core';
import {
  xltHonoMiddleware,
  xltHonoCheckPermission,
  createHonoErrorHandler,
  type XltHonoVariables,
} from '@xlt-token/hono';

const auth = createXltInstance({
  config: {
    tokenName: 'authorization',
    isReadHeader: true,
    isReadCookie: false,
    isReadQuery: true,
  },
  store: new MemoryStore(),
  stpInterface: {
    getPermissionList: async (loginId) => (loginId === 'admin' ? ['user:*'] : ['user:read']),
    getRoleList: async (loginId) => (loginId === 'admin' ? ['admin'] : ['viewer']),
  },
});

const app = new Hono<{ Variables: XltHonoVariables }>();

app.onError(createHonoErrorHandler());

app.use(
  '/api/*',
  xltHonoMiddleware({
    instance: auth,
    ignorePaths: ['/api/public/*', '/api/login'],
    policies: [
      {
        match: '/api/admin/*',
        roles: { list: ['admin'], mode: XltMode.AND },
      },
    ],
  }),
);

app.get('/api/profile', (c) => {
  return c.json({
    loginId: c.get('stpLoginId'),
  });
});

app.delete(
  '/api/users/:id',
  xltHonoCheckPermission(auth, 'user:delete'),
  (c) => c.json({ deleted: c.req.param('id') }),
);
```

## 细粒度路由中间件

除了全局 `xltHonoMiddleware`，还可以按路由按需挂载：

- `xltHonoCheckLogin(instance, options?)`：仅校验登录态
- `xltHonoCheckPermission(instance, permissions, mode?, options?)`：校验权限（支持通配符与 AND / OR）
- `xltHonoCheckRole(instance, roles, mode?, options?)`：校验角色
- `xltHonoCheckSafe(instance, business?, options?)`：校验二级认证窗口

## 多实例隔离

`@xlt-token/hono` 强制要求传入显式 `XltInstance`，不读取全局 `StpUtil`。同一 Hono 应用中可以为 `/user/*` 与 `/admin/*` 挂载两套完全隔离的认证域实例。

## 错误处理

默认情况下，鉴权中间件会把 `XltError` 映射为标准 JSON 错误响应（401 / 403 / 400）。若希望交由 Hono 全局 `app.onError(...)` 统一处理，可在中间件选项中设置 `propagateAuthErrors: true`，并注册 `createHonoErrorHandler()`。
