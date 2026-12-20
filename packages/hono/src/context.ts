import { XltError, type HttpContext } from "@xlt-token/core";
import { HONO_COOKIE_UNSUPPORTED_ERROR } from "./assert-instance.js";
import type { HonoContextLike } from "./types.js";

const contextStateMap = new WeakMap<object, Record<string, unknown>>();

function getOrCreateState(c: HonoContextLike): Record<string, unknown> {
  let state = contextStateMap.get(c);
  if (!state) {
    state = {};
    contextStateMap.set(c, state);
  }
  return state;
}

/**
 * 将 Hono `Context`（或结构兼容的 `HonoContextLike`）适配为 `@xlt-token/core` 的 `HttpContext`。
 *
 * - Header / Query 读取直接委托给 `c.req.header` / `c.req.query`
 * - Cookie 严格遵循 v2.x Cookie 契约决策：`cookies.get()` 固定返回 `null`，`setCookie()` 立即抛错
 * - 响应头通过 `c.header(name, value)` 写入
 * - 请求级 `state` 通过 `WeakMap` 与 `c` 绑定，同一请求多次调用返回同一引用
 */
export function createHonoContext<C extends HonoContextLike>(c: C): HttpContext {
  const state = getOrCreateState(c);

  return {
    headers: {
      get: (name) => {
        const value = c.req.header(name) ?? c.req.header(name.toLowerCase());
        return typeof value === "string" ? value : null;
      },
    },

    cookies: {
      get: () => null,
    },

    query: {
      get: (name) => {
        const value = c.req.query(name);
        return typeof value === "string" ? value : null;
      },
    },

    state,

    setHeader: (name, value) => {
      c.header(name, value);
    },

    setCookie: () => {
      throw new XltError(HONO_COOKIE_UNSUPPORTED_ERROR, "CONFIG_INVALID", 400, {
        adapter: "hono",
        field: "isReadCookie",
      });
    },

    raw: <T = unknown>() => c as unknown as T,
  };
}
