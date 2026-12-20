export { createHonoContext } from "./context.js";
export {
  xltHonoMiddleware,
  xltHonoCheckLogin,
  xltHonoCheckPermission,
  xltHonoCheckRole,
  xltHonoCheckSafe,
} from "./middleware.js";
export { mapXltErrorToHono, createHonoErrorHandler } from "./map-xlt-error.js";
export {
  assertHonoInstance,
  HONO_COOKIE_UNSUPPORTED_ERROR,
  MISSING_INSTANCE_ERROR,
} from "./assert-instance.js";
export {
  matchHonoPolicy,
  mergeRouteAuthMeta,
  resolveHonoRouteAuthMeta,
  shouldCheckLogin,
} from "./resolve-auth-meta.js";
export { runHonoAuth, syncHonoAuthState } from "./run-auth.js";

export type {
  HonoContextLike,
  HonoErrorHandler,
  HonoErrorHandlerOptions,
  HonoErrorStatusCode,
  HonoMiddlewareHandler,
  HonoNext,
  HonoRequestLike,
  MappedHonoXltError,
  XltHonoGuardOptions,
  XltHonoMatcher,
  XltHonoMiddlewareOptions,
  XltHonoRouteAuthMeta,
  XltHonoRoutePolicy,
  XltHonoVariables,
} from "./types.js";

// 核心类型与常用工厂（来自 @xlt-token/core）
export type { XltInstance } from "@xlt-token/core";
export { createXltInstance, MemoryStore, UuidStrategy, XltMode } from "@xlt-token/core";
