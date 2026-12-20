import type { XltInstance, XltMode, XltSession } from "@xlt-token/core";

export type HonoErrorStatusCode = 400 | 401 | 403 | 500;

/**
 * 写入 Hono Context Variables 的标准键集合。
 * 真实 Hono v4 项目可直接用于泛型声明：`new Hono<{ Variables: XltHonoVariables }>()`。
 */
export interface XltHonoVariables {
  /** 鉴权成功后的登录 ID */
  stpLoginId?: string;
  /** 鉴权成功后的 token 值 */
  stpToken?: string;
  /** 鉴权成功后的会话对象（懒加载数据） */
  stpSession?: XltSession;
}

/**
 * 与 Hono v4 `HonoRequest` 结构兼容的最小请求接口，零编译期强耦合，
 * 适用于 Node / Bun / Deno / Cloudflare Workers 等边缘运行时。
 */
export interface HonoRequestLike {
  header(name: string): string | undefined;
  query(name: string): string | undefined;
  readonly path: string;
  readonly url?: string;
  readonly method?: string;
}

/**
 * 与 Hono v4 `Context` 结构兼容的最小上下文接口。
 */
export interface HonoContextLike {
  readonly req: HonoRequestLike;
  header(name: string, value: string): void;
  get(key: string): unknown;
  set(key: string, value: unknown): void;
  json(data: Record<string, unknown>, status?: HonoErrorStatusCode): unknown;
}

export type HonoNext = () => Promise<void>;

export type HonoMiddlewareHandler<C extends HonoContextLike = HonoContextLike> = (
  c: C,
  next: HonoNext,
) => Promise<unknown>;

export type HonoErrorHandler<C extends HonoContextLike = HonoContextLike> = (
  error: unknown,
  c: C,
) => unknown;

/**
 * 路由级鉴权元数据。
 */
export interface XltHonoRouteAuthMeta {
  /** 跳过登录校验（黑名单模式下的白名单） */
  ignore?: boolean;
  /** 声明需要登录（白名单模式下开启校验） */
  requireLogin?: boolean;
  permissions?: { list: string[]; mode: XltMode };
  roles?: { list: string[]; mode: XltMode };
  /** 需要二级认证（安全窗口）的业务名 */
  safeBusiness?: string;
}

export type XltHonoMatcher<C extends HonoContextLike = HonoContextLike> =
  | string
  | RegExp
  | ((c: C) => boolean);

export interface XltHonoRoutePolicy<
  C extends HonoContextLike = HonoContextLike,
> extends XltHonoRouteAuthMeta {
  match: XltHonoMatcher<C> | XltHonoMatcher<C>[];
  methods?: string[];
}

export interface XltHonoGuardOptions {
  /**
   * 鉴权失败时是否抛出异常交给 `app.onError(createHonoErrorHandler())` 统一处理。
   * 默认 `false`：中间件直接通过 `c.json(...)` 返回 401 / 403 / 400 JSON。
   */
  propagateAuthErrors?: boolean;
}

export interface XltHonoMiddlewareOptions<
  C extends HonoContextLike = HonoContextLike,
> extends XltHonoGuardOptions {
  /** 必填：显式认证实例。适配器禁止读取默认实例或 StpUtil。 */
  instance: XltInstance;
  /**
   * 覆盖 `instance.config.defaultCheck`：
   * - `true`：默认拦截全部路由，仅 `ignorePaths` / `ignore: true` 放行
   * - `false`：白名单模式，仅命中登录/权限/角色/二级认证策略的路由才校验
   */
  defaultCheck?: boolean;
  /** 放行路径列表，支持精确路径、前缀、通配符（`*` / `**`）、正则或断言函数 */
  ignorePaths?: XltHonoMatcher<C>[];
  /** 路由鉴权策略（支持登录、权限、角色、二级认证 Safe） */
  policies?: XltHonoRoutePolicy<C>[];
}

export interface MappedHonoXltError {
  status: HonoErrorStatusCode;
  body: Record<string, unknown>;
}

export interface HonoErrorHandlerOptions<C extends HonoContextLike = HonoContextLike> {
  /** 非 `XltError` 异常的自定义兜底处理；未提供时返回 500 JSON */
  onUnhandled?: (error: unknown, c: C) => unknown;
}
