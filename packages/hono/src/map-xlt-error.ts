import {
  NotLoginException,
  NotPermissionException,
  NotRoleException,
  NotSafeException,
  XltError,
} from "@xlt-token/core";
import type {
  HonoContextLike,
  HonoErrorHandler,
  HonoErrorHandlerOptions,
  HonoErrorStatusCode,
  MappedHonoXltError,
} from "./types.js";

function normalizeErrorStatus(status: number): HonoErrorStatusCode {
  if (status === 400 || status === 401 || status === 403) {
    return status;
  }
  return 500;
}

/**
 * 将 `@xlt-token/core` 的 `XltError` 映射为 Hono JSON 响应所需的状态码与响应体。
 *
 * - `NotLoginException` -> 401
 * - `NotPermissionException` / `NotRoleException` / `NotSafeException` -> 403
 * - 其他 `XltError`（如 `CONFIG_INVALID`）-> `err.status`（规范化为 400 / 401 / 403 / 500）
 * - 非 `XltError` 异常返回 `null`
 */
export function mapXltErrorToHono(error: unknown): MappedHonoXltError | null {
  if (error instanceof NotLoginException) {
    return {
      status: 401,
      body: {
        statusCode: 401,
        code: error.code,
        ...error.details,
        message: error.message,
      },
    };
  }

  if (
    error instanceof NotPermissionException ||
    error instanceof NotRoleException ||
    error instanceof NotSafeException
  ) {
    return {
      status: 403,
      body: {
        statusCode: 403,
        code: error.code,
        ...error.details,
        message: error.message,
      },
    };
  }

  if (error instanceof XltError) {
    const status = normalizeErrorStatus(error.status);
    return {
      status,
      body: {
        statusCode: status,
        code: error.code,
        ...error.details,
        message: error.message,
      },
    };
  }

  return null;
}

/**
 * 创建 Hono `app.onError(...)` 错误处理器：
 * 将 `XltError` 统一转为 401 / 403 / 400 JSON 响应，其余异常交由 `onUnhandled` 或返回 500 JSON。
 */
export function createHonoErrorHandler<C extends HonoContextLike = HonoContextLike>(
  options: HonoErrorHandlerOptions<C> = {},
): HonoErrorHandler<C> {
  return (error: unknown, c: C) => {
    const mapped = mapXltErrorToHono(error);
    if (mapped) {
      return c.json(mapped.body, mapped.status);
    }

    if (options.onUnhandled) {
      return options.onUnhandled(error, c);
    }

    const message = error instanceof Error ? error.message : "Internal Server Error";
    return c.json(
      {
        statusCode: 500,
        code: "INTERNAL_SERVER_ERROR",
        message,
      },
      500,
    );
  };
}
