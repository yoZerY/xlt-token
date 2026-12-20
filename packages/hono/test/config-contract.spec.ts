import { describe, expect, it } from "vitest";
import { createXltInstance, XltError, type XltInstance } from "@xlt-token/core";
import {
  assertHonoInstance,
  xltHonoCheckLogin,
  xltHonoCheckPermission,
  xltHonoCheckRole,
  xltHonoCheckSafe,
  xltHonoMiddleware,
} from "../src/index.js";

const REQUIRED_BOUNDARY_TEXT = "Hono/Elysia adapter only supports Header and Query token sources.";
const REQUIRED_FIX_TEXT =
  "Set isReadCookie: false and use Header or Query, or use the NestJS/Express/Fastify adapter for Cookie support.";

describe("Hono adapter config-level contract", () => {
  it("rejects isReadCookie: true synchronously at initialization time across all middleware factories", () => {
    const cookieInstance = createXltInstance({
      config: { isReadCookie: true },
    });

    const factories: Array<() => unknown> = [
      () => assertHonoInstance(cookieInstance),
      () => xltHonoMiddleware({ instance: cookieInstance }),
      () => xltHonoCheckLogin(cookieInstance),
      () => xltHonoCheckPermission(cookieInstance, "order:read"),
      () => xltHonoCheckRole(cookieInstance, "admin"),
      () => xltHonoCheckSafe(cookieInstance, "pay"),
    ];

    for (const invoke of factories) {
      try {
        invoke();
        expect.unreachable("Expected initialization to throw for isReadCookie: true");
      } catch (error) {
        expect(error).toBeInstanceOf(XltError);
        const xltError = error as XltError;
        expect(xltError.code).toBe("CONFIG_INVALID");
        expect(xltError.status).toBe(400);
        expect(xltError.message).toContain(REQUIRED_BOUNDARY_TEXT);
        expect(xltError.message).toContain(REQUIRED_FIX_TEXT);
      }
    }
  });

  it("rejects missing or incomplete XltInstance at initialization time", () => {
    expect(() => xltHonoMiddleware({ instance: undefined as unknown as XltInstance })).toThrow(
      XltError,
    );
    expect(() => xltHonoCheckLogin(null as unknown as XltInstance)).toThrow(XltError);
    expect(() => assertHonoInstance({} as XltInstance)).toThrow(/explicit XltInstance/);
  });

  it("accepts Header and Query token source configurations when isReadCookie is false", () => {
    const instance = createXltInstance({
      config: {
        isReadHeader: true,
        isReadQuery: true,
        isReadCookie: false,
      },
    });

    expect(() => xltHonoMiddleware({ instance })).not.toThrow();
    expect(() => xltHonoCheckLogin(instance)).not.toThrow();
    expect(() => xltHonoCheckPermission(instance, ["user:read"])).not.toThrow();
    expect(() => xltHonoCheckRole(instance, ["admin"])).not.toThrow();
    expect(() => xltHonoCheckSafe(instance, "pay")).not.toThrow();
  });
});
