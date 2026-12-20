import { describe, expect, it, vi } from "vitest";
import {
  NotLoginException,
  NotLoginType,
  NotPermissionException,
  NotRoleException,
  NotSafeException,
  XltError,
  XltMode,
} from "@xlt-token/core";
import { createHonoErrorHandler, mapXltErrorToHono } from "../src/index.js";
import { createMockHonoContext } from "./helpers/mock-hono-context.js";

describe("mapXltErrorToHono & createHonoErrorHandler", () => {
  it.each([
    [NotLoginType.NOT_TOKEN, "TOKEN_MISSING"],
    [NotLoginType.INVALID_TOKEN, "TOKEN_INVALID"],
    [NotLoginType.TOKEN_TIMEOUT, "TOKEN_TIMEOUT"],
    [NotLoginType.TOKEN_FREEZE, "TOKEN_FREEZE"],
    [NotLoginType.BE_REPLACED, "TOKEN_REPLACED"],
    [NotLoginType.KICK_OUT, "TOKEN_KICKED_OUT"],
  ])("maps NotLoginException(%s) to 401 with code %s", (type, expectedCode) => {
    const mapped = mapXltErrorToHono(new NotLoginException(type));

    expect(mapped).not.toBeNull();
    expect(mapped?.status).toBe(401);
    expect(mapped?.body).toMatchObject({
      statusCode: 401,
      code: expectedCode,
      type,
    });
  });

  it("maps NotPermissionException to 403 with PERMISSION_DENIED", () => {
    const mapped = mapXltErrorToHono(new NotPermissionException(["order:write"], XltMode.AND));

    expect(mapped).toEqual({
      status: 403,
      body: expect.objectContaining({
        statusCode: 403,
        code: "PERMISSION_DENIED",
        permission: ["order:write"],
        mode: XltMode.AND,
      }),
    });
  });

  it("maps NotRoleException to 403 with ROLE_DENIED", () => {
    const mapped = mapXltErrorToHono(new NotRoleException(["admin"], XltMode.OR));

    expect(mapped).toEqual({
      status: 403,
      body: expect.objectContaining({
        statusCode: 403,
        code: "ROLE_DENIED",
        role: ["admin"],
        mode: XltMode.OR,
      }),
    });
  });

  it("maps NotSafeException to 403 with SAFE_REQUIRED", () => {
    const mapped = mapXltErrorToHono(new NotSafeException("pay"));

    expect(mapped).toEqual({
      status: 403,
      body: expect.objectContaining({
        statusCode: 403,
        code: "SAFE_REQUIRED",
        business: "pay",
      }),
    });
  });

  it("maps generic XltError (CONFIG_INVALID -> 400 and non-standard status -> 500)", () => {
    const configErr = new XltError("bad config", "CONFIG_INVALID", 400, { field: "isReadCookie" });
    expect(mapXltErrorToHono(configErr)).toEqual({
      status: 400,
      body: {
        statusCode: 400,
        code: "CONFIG_INVALID",
        field: "isReadCookie",
        message: "bad config",
      },
    });

    const unusualErr = new XltError("service issue", "CONFIG_INVALID", 503);
    expect(mapXltErrorToHono(unusualErr)).toEqual({
      status: 500,
      body: {
        statusCode: 500,
        code: "CONFIG_INVALID",
        message: "service issue",
      },
    });
  });

  it("returns null for non-XltError values", () => {
    expect(mapXltErrorToHono(new Error("generic"))).toBeNull();
    expect(mapXltErrorToHono("plain-string")).toBeNull();
    expect(mapXltErrorToHono(null)).toBeNull();
  });

  it("createHonoErrorHandler responds with JSON for XltError and defaults to 500 for unknown errors", () => {
    const handler = createHonoErrorHandler();

    const c401 = createMockHonoContext();
    handler(new NotLoginException(NotLoginType.NOT_TOKEN), c401);
    expect(c401.lastJson).toMatchObject({
      status: 401,
      body: { statusCode: 401, code: "TOKEN_MISSING" },
    });

    const c403 = createMockHonoContext();
    handler(new NotPermissionException(["user:delete"], XltMode.AND), c403);
    expect(c403.lastJson).toMatchObject({
      status: 403,
      body: { statusCode: 403, code: "PERMISSION_DENIED" },
    });

    const c400 = createMockHonoContext();
    handler(new XltError("invalid cfg", "CONFIG_INVALID", 400), c400);
    expect(c400.lastJson).toMatchObject({
      status: 400,
      body: { statusCode: 400, code: "CONFIG_INVALID", message: "invalid cfg" },
    });

    const c500 = createMockHonoContext();
    handler(new Error("unexpected crash"), c500);
    expect(c500.lastJson).toEqual({
      status: 500,
      body: {
        statusCode: 500,
        code: "INTERNAL_SERVER_ERROR",
        message: "unexpected crash",
      },
    });

    const cUnknown = createMockHonoContext();
    handler("non-error", cUnknown);
    expect(cUnknown.lastJson).toEqual({
      status: 500,
      body: {
        statusCode: 500,
        code: "INTERNAL_SERVER_ERROR",
        message: "Internal Server Error",
      },
    });
  });

  it("supports custom onUnhandled callback in createHonoErrorHandler", () => {
    const onUnhandled = vi.fn((_err, c) => c.json({ custom: true }, 500));
    const handler = createHonoErrorHandler({ onUnhandled });
    const c = createMockHonoContext();
    const err = new Error("boom");

    handler(err, c);
    expect(onUnhandled).toHaveBeenCalledWith(err, c);
    expect(c.lastJson).toEqual({ status: 500, body: { custom: true } });
  });
});
