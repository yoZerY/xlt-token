import type { AuthResult, HttpContext, XltInstance } from "@xlt-token/core";
import type { HonoContextLike, XltHonoRouteAuthMeta } from "./types.js";

/**
 * 编排登录 + 权限 + 角色 + 二级认证校验。
 * 与 Express / Fastify 适配器语义一致。
 */
export async function runHonoAuth(
  instance: XltInstance,
  httpCtx: HttpContext,
  meta: XltHonoRouteAuthMeta,
): Promise<AuthResult> {
  const result = await instance.stpLogic.checkLogin(httpCtx);

  if (meta.permissions) {
    await instance.stpPermLogic.checkPermission(
      result.loginId!,
      meta.permissions.list,
      meta.permissions.mode,
    );
  }

  if (meta.roles) {
    await instance.stpPermLogic.checkRole(result.loginId!, meta.roles.list, meta.roles.mode);
  }

  if (meta.safeBusiness) {
    await instance.stpLogic.checkSafe(result.token!, meta.safeBusiness);
  }

  return result;
}

/**
 * 将鉴权成功后的登录态同步到 Hono Context Variables（`stpLoginId` / `stpToken` / `stpSession`）。
 */
export function syncHonoAuthState(
  c: HonoContextLike,
  ctx: HttpContext,
  instance: XltInstance,
): void {
  const loginId = ctx.state.stpLoginId;
  const token = ctx.state.stpToken;

  if (loginId != null) {
    const id = String(loginId);
    c.set("stpLoginId", id);
    c.set("stpSession", instance.stpLogic.getSession(id));
  }

  if (token != null) {
    c.set("stpToken", String(token));
  }
}
