import { describe, expect, it, vi } from "vitest";
import {
  createXltInstance,
  MemoryStore,
  NotLoginException,
  NotPermissionException,
  NotRoleException,
  NotSafeException,
  XltMode,
} from "@xlt-token/core";
import {
  createHonoErrorHandler,
  xltHonoCheckLogin,
  xltHonoCheckPermission,
  xltHonoCheckRole,
  xltHonoCheckSafe,
  xltHonoMiddleware,
} from "../src/index.js";
import { createMockHonoContext } from "./helpers/mock-hono-context.js";

function createTestInstance(configOverrides: Record<string, unknown> = {}) {
  return createXltInstance({
    config: {
      isReadHeader: true,
      isReadCookie: false,
      isReadQuery: false,
      tokenPrefix: "Bearer ",
      ...configOverrides,
    },
    store: new MemoryStore(),
    stpInterface: {
      getPermissionList: async (loginId: string) => {
        if (loginId === "admin-1") return ["user:read", "user:write", "order:*"];
        if (loginId === "viewer-1") return ["user:read"];
        return [];
      },
      getRoleList: async (loginId: string) => {
        if (loginId === "admin-1") return ["admin", "ops"];
        if (loginId === "viewer-1") return ["viewer"];
        return [];
      },
    },
  });
}

describe("xltHonoMiddleware — token sources (Header & Query)", () => {
  it("authenticates via Header with Bearer prefix and sets stpLoginId / stpToken / stpSession", async () => {
    const instance = createTestInstance();
    const token = await instance.stpLogic.login("admin-1");
    const mw = xltHonoMiddleware({ instance });

    const c = createMockHonoContext({
      path: "/api/me",
      headers: { Authorization: `Bearer ${token}` },
    });
    const next = vi.fn(async () => {});

    await mw(c, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(c.get("stpLoginId")).toBe("admin-1");
    expect(c.get("stpToken")).toBe(token);
    expect(c.get("stpSession")).toBeDefined();
  });

  it("authenticates via Query when isReadQuery is enabled", async () => {
    const instance = createTestInstance({
      tokenName: "access_token",
      isReadHeader: false,
      isReadQuery: true,
    });
    const token = await instance.stpLogic.login("viewer-1");
    const mw = xltHonoMiddleware({ instance });

    const c = createMockHonoContext({
      path: "/api/profile",
      query: { access_token: token },
    });
    const next = vi.fn(async () => {});

    await mw(c, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(c.get("stpLoginId")).toBe("viewer-1");
    expect(c.get("stpToken")).toBe(token);
  });

  it("rejects missing token with 401 TOKEN_MISSING JSON response", async () => {
    const instance = createTestInstance();
    const mw = xltHonoMiddleware({ instance });

    const c = createMockHonoContext({ path: "/api/me" });
    const next = vi.fn(async () => {});

    await mw(c, next);

    expect(next).not.toHaveBeenCalled();
    expect(c.lastJson).toMatchObject({
      status: 401,
      body: { statusCode: 401, code: "TOKEN_MISSING" },
    });
  });
});

describe("xltHonoMiddleware — ignorePaths, defaultCheck & policies", () => {
  it("bypasses auth for string prefix, wildcard (* and **), regex, and predicate ignorePaths", async () => {
    const instance = createTestInstance();
    const mw = xltHonoMiddleware({
      instance,
      ignorePaths: [
        "/api/public",
        "/static/*",
        "/api/*/health",
        "/docs/**",
        /^\/metrics$/,
        (c) => c.req.header("x-internal-bypass") === "1",
      ],
    });

    const allowedContexts = [
      createMockHonoContext({ path: "/api/public" }),
      createMockHonoContext({ path: "/api/public/info" }),
      createMockHonoContext({ path: "/static/logo.png" }),
      createMockHonoContext({ path: "/static/js/app.js" }),
      createMockHonoContext({ path: "/api/v1/health" }),
      createMockHonoContext({ path: "/docs/a/b/c" }),
      createMockHonoContext({ path: "/metrics" }),
      createMockHonoContext({ path: "/private", headers: { "x-internal-bypass": "1" } }),
    ];

    for (const c of allowedContexts) {
      const next = vi.fn(async () => {});
      await mw(c, next);
      expect(next).toHaveBeenCalledTimes(1);
    }

    // Prefix boundary: /api/public must NOT match /api/publicity
    const blocked = createMockHonoContext({ path: "/api/publicity" });
    const blockedNext = vi.fn(async () => {});
    await mw(blocked, blockedNext);
    expect(blockedNext).not.toHaveBeenCalled();
    expect(blocked.lastJson?.status).toBe(401);
  });

  it("supports defaultCheck: false (whitelist mode) with policy-based enforcement", async () => {
    const instance = createTestInstance();
    const token = await instance.stpLogic.login("viewer-1");
    const mw = xltHonoMiddleware({
      instance,
      defaultCheck: false,
      policies: [
        { match: "/api/me", requireLogin: true },
        {
          match: "/api/orders",
          methods: ["POST"],
          permissions: { list: ["order:create"], mode: XltMode.AND },
        },
      ],
    });

    // Unlisted route passes without token
    const openCtx = createMockHonoContext({ path: "/api/open", method: "GET" });
    const openNext = vi.fn(async () => {});
    await mw(openCtx, openNext);
    expect(openNext).toHaveBeenCalledTimes(1);

    // GET /api/orders does not match POST policy -> passes
    const getOrdersCtx = createMockHonoContext({ path: "/api/orders", method: "GET" });
    const getOrdersNext = vi.fn(async () => {});
    await mw(getOrdersCtx, getOrdersNext);
    expect(getOrdersNext).toHaveBeenCalledTimes(1);

    // /api/me requires login
    const meUnauth = createMockHonoContext({ path: "/api/me" });
    await mw(
      meUnauth,
      vi.fn(async () => {}),
    );
    expect(meUnauth.lastJson?.status).toBe(401);

    // POST /api/orders with viewer-1 fails permission check (403)
    const postOrders = createMockHonoContext({
      path: "/api/orders",
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    await mw(
      postOrders,
      vi.fn(async () => {}),
    );
    expect(postOrders.lastJson).toMatchObject({
      status: 403,
      body: { statusCode: 403, code: "PERMISSION_DENIED" },
    });
  });

  it("enforces permissions (AND/OR + wildcard), roles (AND/OR), and Safe via policies", async () => {
    const instance = createTestInstance();
    const adminToken = await instance.stpLogic.login("admin-1");
    const viewerToken = await instance.stpLogic.login("viewer-1");

    const mw = xltHonoMiddleware({
      instance,
      policies: [
        {
          match: "/api/orders",
          permissions: { list: ["order:create", "order:delete"], mode: XltMode.AND },
        },
        {
          match: "/api/dashboard",
          permissions: { list: ["billing:read", "user:read"], mode: XltMode.OR },
        },
        {
          match: "/api/admin",
          roles: { list: ["admin", "super"], mode: XltMode.OR },
        },
        {
          match: "/api/admin/strict",
          roles: { list: ["ops"], mode: XltMode.AND },
        },
        {
          match: "/api/pay",
          methods: ["POST"],
          safeBusiness: "pay",
        },
      ],
    });

    // Wildcard order:* satisfies order:create AND order:delete
    const cOrder = createMockHonoContext({
      path: "/api/orders",
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    const nextOrder = vi.fn(async () => {});
    await mw(cOrder, nextOrder);
    expect(nextOrder).toHaveBeenCalledTimes(1);

    // OR mode: viewer-1 has user:read
    const cDash = createMockHonoContext({
      path: "/api/dashboard",
      headers: { Authorization: `Bearer ${viewerToken}` },
    });
    const nextDash = vi.fn(async () => {});
    await mw(cDash, nextDash);
    expect(nextDash).toHaveBeenCalledTimes(1);

    // Merged role policies: /api/admin/strict merges ["admin", "super"] + ["ops"] with AND
    const cStrict = createMockHonoContext({
      path: "/api/admin/strict",
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    await mw(
      cStrict,
      vi.fn(async () => {}),
    );
    expect(cStrict.lastJson).toMatchObject({
      status: 403,
      body: { statusCode: 403, code: "ROLE_DENIED" },
    });

    // Safe check before openSafe -> 403 SAFE_REQUIRED
    const cPayBefore = createMockHonoContext({
      path: "/api/pay",
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    await mw(
      cPayBefore,
      vi.fn(async () => {}),
    );
    expect(cPayBefore.lastJson).toMatchObject({
      status: 403,
      body: { statusCode: 403, code: "SAFE_REQUIRED", business: "pay" },
    });

    // After openSafe -> passes
    await instance.stpLogic.openSafe(adminToken, "pay", 120);
    const cPayAfter = createMockHonoContext({
      path: "/api/pay",
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    const nextPay = vi.fn(async () => {});
    await mw(cPayAfter, nextPay);
    expect(nextPay).toHaveBeenCalledTimes(1);
  });

  it("propagates errors when propagateAuthErrors is true so createHonoErrorHandler can format them", async () => {
    const instance = createTestInstance();
    const mw = xltHonoMiddleware({ instance, propagateAuthErrors: true });
    const errorHandler = createHonoErrorHandler();
    const c = createMockHonoContext({ path: "/api/secret" });

    let caught: unknown;
    try {
      await mw(c, async () => {});
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(NotLoginException);
    errorHandler(caught, c);
    expect(c.lastJson).toMatchObject({
      status: 401,
      body: { statusCode: 401, code: "TOKEN_MISSING" },
    });
  });

  it("merges multiple matching permission policies, handles malformed URI paths, and rethrows non-XltError", async () => {
    const instance = createTestInstance();
    const viewerToken = await instance.stpLogic.login("viewer-1");

    const mw = xltHonoMiddleware({
      instance,
      policies: [
        {
          match: "/api/reports/*",
          permissions: { list: ["user:read"], mode: XltMode.AND },
        },
        {
          match: "/api/reports/export/*",
          permissions: { list: ["report:export"], mode: XltMode.AND },
        },
      ],
    });

    // Malformed percent-encoding falls back cleanly without throwing decodeURI error
    const cMalformed = createMockHonoContext({
      path: "/api/reports/export/%E0%A4%A",
      headers: { Authorization: `Bearer ${viewerToken}` },
    });
    await mw(
      cMalformed,
      vi.fn(async () => {}),
    );
    expect(cMalformed.lastJson).toMatchObject({
      status: 403,
      body: { statusCode: 403, code: "PERMISSION_DENIED" },
    });

    // Non-XltError thrown during auth check is rethrown untouched
    const boomInstance = createTestInstance();
    vi.spyOn(boomInstance.stpLogic, "checkLogin").mockRejectedValueOnce(new Error("store down"));
    const boomMw = xltHonoMiddleware({ instance: boomInstance });
    const cBoom = createMockHonoContext({ path: "/api/boom" });
    await expect(boomMw(cBoom, async () => {})).rejects.toThrow("store down");
  });
});

describe("Granular route middlewares", () => {
  it("xltHonoCheckLogin enforces login and populates context variables", async () => {
    const instance = createTestInstance();
    const token = await instance.stpLogic.login("viewer-1");
    const guard = xltHonoCheckLogin(instance);

    const unauth = createMockHonoContext({ path: "/me" });
    await guard(
      unauth,
      vi.fn(async () => {}),
    );
    expect(unauth.lastJson?.status).toBe(401);

    const auth = createMockHonoContext({
      path: "/me",
      headers: { Authorization: `Bearer ${token}` },
    });
    const next = vi.fn(async () => {});
    await guard(auth, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(auth.get("stpLoginId")).toBe("viewer-1");
    expect(auth.get("stpToken")).toBe(token);
  });

  it("xltHonoCheckPermission supports single/array permissions, AND/OR modes, and wildcard", async () => {
    const instance = createTestInstance();
    const adminToken = await instance.stpLogic.login("admin-1");
    const viewerToken = await instance.stpLogic.login("viewer-1");

    const wildcardGuard = xltHonoCheckPermission(instance, "order:refund");
    const cOk = createMockHonoContext({ headers: { Authorization: `Bearer ${adminToken}` } });
    const nextOk = vi.fn(async () => {});
    await wildcardGuard(cOk, nextOk);
    expect(nextOk).toHaveBeenCalledTimes(1);

    const andGuard = xltHonoCheckPermission(instance, ["user:read", "user:write"], XltMode.AND, {
      propagateAuthErrors: true,
    });
    const cFail = createMockHonoContext({ headers: { Authorization: `Bearer ${viewerToken}` } });
    await expect(andGuard(cFail, async () => {})).rejects.toBeInstanceOf(NotPermissionException);

    const orGuard = xltHonoCheckPermission(instance, ["user:write", "user:read"], XltMode.OR);
    const cOr = createMockHonoContext({ headers: { Authorization: `Bearer ${viewerToken}` } });
    const nextOr = vi.fn(async () => {});
    await orGuard(cOr, nextOr);
    expect(nextOr).toHaveBeenCalledTimes(1);
  });

  it("xltHonoCheckRole enforces roles in AND/OR modes", async () => {
    const instance = createTestInstance();
    const adminToken = await instance.stpLogic.login("admin-1");
    const viewerToken = await instance.stpLogic.login("viewer-1");

    const roleGuard = xltHonoCheckRole(instance, ["admin", "ops"], XltMode.AND);
    const cOk = createMockHonoContext({ headers: { Authorization: `Bearer ${adminToken}` } });
    const nextOk = vi.fn(async () => {});
    await roleGuard(cOk, nextOk);
    expect(nextOk).toHaveBeenCalledTimes(1);

    const cFail = createMockHonoContext({ headers: { Authorization: `Bearer ${viewerToken}` } });
    await roleGuard(
      cFail,
      vi.fn(async () => {}),
    );
    expect(cFail.lastJson).toMatchObject({
      status: 403,
      body: { statusCode: 403, code: "ROLE_DENIED" },
    });

    const propagateGuard = xltHonoCheckRole(instance, "admin", XltMode.AND, {
      propagateAuthErrors: true,
    });
    await expect(propagateGuard(cFail, async () => {})).rejects.toBeInstanceOf(NotRoleException);
  });

  it("xltHonoCheckSafe enforces secondary authentication window (default and custom business)", async () => {
    const instance = createTestInstance();
    const token = await instance.stpLogic.login("admin-1");

    const defaultSafeGuard = xltHonoCheckSafe(instance, undefined, { propagateAuthErrors: true });
    const cBefore = createMockHonoContext({ headers: { Authorization: `Bearer ${token}` } });
    await expect(defaultSafeGuard(cBefore, async () => {})).rejects.toBeInstanceOf(
      NotSafeException,
    );

    await instance.stpLogic.openSafe(token, "default", 60);
    const nextDefault = vi.fn(async () => {});
    await defaultSafeGuard(cBefore, nextDefault);
    expect(nextDefault).toHaveBeenCalledTimes(1);

    const payGuard = xltHonoCheckSafe(instance, "pay");
    const cPay = createMockHonoContext({ headers: { Authorization: `Bearer ${token}` } });
    await payGuard(
      cPay,
      vi.fn(async () => {}),
    );
    expect(cPay.lastJson).toMatchObject({
      status: 403,
      body: { statusCode: 403, code: "SAFE_REQUIRED", business: "pay" },
    });

    await instance.stpLogic.openSafe(token, "pay", 60);
    const nextPay = vi.fn(async () => {});
    await payGuard(cPay, nextPay);
    expect(nextPay).toHaveBeenCalledTimes(1);
  });
});

describe("Multi-XltInstance isolation", () => {
  it("isolates two XltInstance middlewares with distinct token names and stores", async () => {
    const userAuth = createXltInstance({
      config: { tokenName: "x-user-token", tokenPrefix: "", isReadCookie: false },
      store: new MemoryStore(),
    });
    const adminAuth = createXltInstance({
      config: { tokenName: "x-admin-token", tokenPrefix: "", isReadCookie: false },
      store: new MemoryStore(),
    });

    const userToken = await userAuth.stpLogic.login("u-100");
    const adminToken = await adminAuth.stpLogic.login("a-999");

    const userMw = xltHonoMiddleware({ instance: userAuth });
    const adminMw = xltHonoMiddleware({ instance: adminAuth });

    // User token works on userMw
    const cUserOk = createMockHonoContext({
      path: "/user/me",
      headers: { "x-user-token": userToken },
    });
    const nextUser = vi.fn(async () => {});
    await userMw(cUserOk, nextUser);
    expect(nextUser).toHaveBeenCalledTimes(1);
    expect(cUserOk.get("stpLoginId")).toBe("u-100");

    // User token MUST NOT work on adminMw (even if placed in x-admin-token header)
    const cCross = createMockHonoContext({
      path: "/admin/me",
      headers: { "x-admin-token": userToken },
    });
    const nextCross = vi.fn(async () => {});
    await adminMw(cCross, nextCross);
    expect(nextCross).not.toHaveBeenCalled();
    expect(cCross.lastJson).toMatchObject({
      status: 401,
      body: { statusCode: 401, code: "TOKEN_INVALID" },
    });

    // Admin token works on adminMw
    const cAdminOk = createMockHonoContext({
      path: "/admin/me",
      headers: { "x-admin-token": adminToken },
    });
    const nextAdmin = vi.fn(async () => {});
    await adminMw(cAdminOk, nextAdmin);
    expect(nextAdmin).toHaveBeenCalledTimes(1);
    expect(cAdminOk.get("stpLoginId")).toBe("a-999");
  });
});
