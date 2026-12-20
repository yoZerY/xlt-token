import { XltMode, type XltInstance } from "@xlt-token/core";
import { assertHonoInstance } from "./assert-instance.js";
import { createHonoContext } from "./context.js";
import { mapXltErrorToHono } from "./map-xlt-error.js";
import { resolveHonoRouteAuthMeta, shouldCheckLogin } from "./resolve-auth-meta.js";
import { runHonoAuth, syncHonoAuthState } from "./run-auth.js";
import type {
  HonoContextLike,
  HonoMiddlewareHandler,
  XltHonoGuardOptions,
  XltHonoMiddlewareOptions,
  XltHonoRouteAuthMeta,
} from "./types.js";

function executeGuard<C extends HonoContextLike>(
  instance: XltInstance,
  meta: XltHonoRouteAuthMeta,
  options: XltHonoGuardOptions = {},
): HonoMiddlewareHandler<C> {
  return async (c, next) => {
    const httpCtx = createHonoContext(c);

    try {
      await runHonoAuth(instance, httpCtx, meta);
      syncHonoAuthState(c, httpCtx, instance);
    } catch (error) {
      if (options.propagateAuthErrors) {
        throw error;
      }
      const mapped = mapXltErrorToHono(error);
      if (mapped) {
        return c.json(mapped.body, mapped.status);
      }
      throw error;
    }

    await next();
  };
}

/**
 * Hono 全局鉴权中间件。
 *
 * - 强制接收显式 `XltInstance`，禁止依赖全局 `StpUtil`
 * - 初始化阶段校验 Cookie 契约（`isReadCookie: true` 立即抛错）
 * - 支持 `defaultCheck`、`ignorePaths`（字符串 / 通配符 / 正则 / 函数）与路由 `policies`
 * - 校验通过后将 `stpLoginId`、`stpToken`、`stpSession` 写入 Hono Context
 */
export function xltHonoMiddleware<C extends HonoContextLike = HonoContextLike>(
  options: XltHonoMiddlewareOptions<C>,
): HonoMiddlewareHandler<C> {
  assertHonoInstance(options?.instance);
  const { instance } = options;
  const defaultCheck = options.defaultCheck ?? instance.config.defaultCheck;

  return async (c, next) => {
    const meta = resolveHonoRouteAuthMeta(c, options);
    if (!shouldCheckLogin(meta, defaultCheck)) {
      await next();
      return;
    }

    const httpCtx = createHonoContext(c);

    try {
      await runHonoAuth(instance, httpCtx, meta);
      syncHonoAuthState(c, httpCtx, instance);
    } catch (error) {
      if (options.propagateAuthErrors) {
        throw error;
      }
      const mapped = mapXltErrorToHono(error);
      if (mapped) {
        return c.json(mapped.body, mapped.status);
      }
      throw error;
    }

    await next();
  };
}

/**
 * 细粒度路由中间件：强制校验登录态并写入 `stpLoginId` / `stpToken`。
 */
export function xltHonoCheckLogin<C extends HonoContextLike = HonoContextLike>(
  instance: XltInstance,
  options?: XltHonoGuardOptions,
): HonoMiddlewareHandler<C> {
  assertHonoInstance(instance);
  return executeGuard<C>(instance, { requireLogin: true }, options);
}

/**
 * 细粒度路由中间件：校验登录态与权限列表（默认 `XltMode.AND`，支持通配符匹配）。
 */
export function xltHonoCheckPermission<C extends HonoContextLike = HonoContextLike>(
  instance: XltInstance,
  permissions: string | string[],
  mode: XltMode = XltMode.AND,
  options?: XltHonoGuardOptions,
): HonoMiddlewareHandler<C> {
  assertHonoInstance(instance);
  const list = Array.isArray(permissions) ? permissions : [permissions];
  return executeGuard<C>(instance, { permissions: { list, mode } }, options);
}

/**
 * 细粒度路由中间件：校验登录态与角色列表（默认 `XltMode.AND`）。
 */
export function xltHonoCheckRole<C extends HonoContextLike = HonoContextLike>(
  instance: XltInstance,
  roles: string | string[],
  mode: XltMode = XltMode.AND,
  options?: XltHonoGuardOptions,
): HonoMiddlewareHandler<C> {
  assertHonoInstance(instance);
  const list = Array.isArray(roles) ? roles : [roles];
  return executeGuard<C>(instance, { roles: { list, mode } }, options);
}

/**
 * 细粒度路由中间件：校验登录态与二级认证安全窗口（Safe）。
 */
export function xltHonoCheckSafe<C extends HonoContextLike = HonoContextLike>(
  instance: XltInstance,
  business = "default",
  options?: XltHonoGuardOptions,
): HonoMiddlewareHandler<C> {
  assertHonoInstance(instance);
  return executeGuard<C>(instance, { safeBusiness: business }, options);
}
