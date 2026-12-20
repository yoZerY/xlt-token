import { describe, expect, it } from "vitest";
import { XltError } from "@xlt-token/core";
import { createHonoContext, HONO_COOKIE_UNSUPPORTED_ERROR } from "../src/index.js";
import { createMockHonoContext } from "./helpers/mock-hono-context.js";

describe("createHonoContext", () => {
  it("reads headers case-insensitively and returns null when missing", () => {
    const c = createMockHonoContext({
      headers: { Authorization: "Bearer tok-123" },
    });
    const ctx = createHonoContext(c);

    expect(ctx.headers.get("authorization")).toBe("Bearer tok-123");
    expect(ctx.headers.get("Authorization")).toBe("Bearer tok-123");
    expect(ctx.headers.get("x-missing")).toBeNull();
  });

  it("reads query parameters and returns null when missing", () => {
    const c = createMockHonoContext({
      query: { token: "q-tok-456" },
    });
    const ctx = createHonoContext(c);

    expect(ctx.query.get("token")).toBe("q-tok-456");
    expect(ctx.query.get("absent")).toBeNull();
  });

  it("always returns null for cookies.get() and rejects setCookie()", () => {
    const c = createMockHonoContext({
      headers: { cookie: "authorization=should-not-be-read" },
    });
    const ctx = createHonoContext(c);

    expect(ctx.cookies.get("authorization")).toBeNull();
    expect(() => ctx.setCookie("authorization", "tok")).toThrow(XltError);
    expect(() => ctx.setCookie("authorization", "tok")).toThrow(HONO_COOKIE_UNSUPPORTED_ERROR);
  });

  it("writes response headers via c.header()", () => {
    const c = createMockHonoContext();
    const ctx = createHonoContext(c);

    ctx.setHeader("X-Auth-User", "u-1001");
    expect(c.responseHeaders["X-Auth-User"]).toBe("u-1001");
  });

  it("shares the same state object across repeated calls for the same context and isolates different contexts", () => {
    const c1 = createMockHonoContext();
    const c2 = createMockHonoContext();

    const ctx1a = createHonoContext(c1);
    const ctx1b = createHonoContext(c1);
    const ctx2 = createHonoContext(c2);

    ctx1a.state.stpLoginId = "1001";
    expect(ctx1b.state).toBe(ctx1a.state);
    expect(ctx1b.state.stpLoginId).toBe("1001");
    expect(ctx2.state).not.toBe(ctx1a.state);
    expect(ctx2.state.stpLoginId).toBeUndefined();
  });

  it("exposes the raw Hono context via raw()", () => {
    const c = createMockHonoContext({ path: "/raw" });
    const ctx = createHonoContext(c);

    expect(ctx.raw()).toBe(c);
  });
});
