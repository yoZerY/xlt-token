import { XltError, type XltInstance } from "@xlt-token/core";

export const MISSING_INSTANCE_ERROR =
  "xlt-token Hono adapter requires an explicit XltInstance. Create one with createXltInstance() and pass it explicitly.";

export const HONO_COOKIE_UNSUPPORTED_ERROR =
  "Hono/Elysia adapter only supports Header and Query token sources. Set isReadCookie: false and use Header or Query, or use the NestJS/Express/Fastify adapter for Cookie support.";

/**
 * 初始化期校验：
 * 1. 强制要求显式传入完整 `XltInstance`，禁止回退全局 `StpUtil`；
 * 2. 严格执行 Cookie 契约决策（docs/guide/cookie-contract.md §4），
 *    在初始化阶段而非请求期拒绝 `isReadCookie: true`。
 */
export function assertHonoInstance(
  instance: XltInstance | undefined | null,
): asserts instance is XltInstance {
  if (!instance || !instance.config || !instance.stpLogic || !instance.stpPermLogic) {
    throw new XltError(MISSING_INSTANCE_ERROR, "CONFIG_INVALID", 400, {
      adapter: "hono",
      field: "instance",
    });
  }

  if (instance.config.isReadCookie === true) {
    throw new XltError(HONO_COOKIE_UNSUPPORTED_ERROR, "CONFIG_INVALID", 400, {
      adapter: "hono",
      field: "isReadCookie",
    });
  }
}
