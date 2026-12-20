import type {
  HonoContextLike,
  XltHonoMatcher,
  XltHonoMiddlewareOptions,
  XltHonoRouteAuthMeta,
  XltHonoRoutePolicy,
} from "./types.js";

function extractPathname(c: HonoContextLike): string {
  const rawPath = c.req.path || "/";
  const withoutQuery = rawPath.split("?")[0] ?? "/";
  try {
    return decodeURI(withoutQuery);
  } catch {
    return withoutQuery;
  }
}

function escapeRegExp(segment: string): string {
  return segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function matchWildcardPath(pathname: string, pattern: string): boolean {
  const normalized = pattern.replace(/\/+$/, "") || "/";

  // 尾部 `/*` 兼容 Hono 风格：匹配该前缀下的单层或多层子路径（但不匹配兄弟前缀）
  if (normalized.endsWith("/*") && !normalized.slice(0, -2).includes("*")) {
    const base = normalized.slice(0, -2) || "/";
    if (base === "/") return pathname.startsWith("/");
    return pathname === base || pathname.startsWith(`${base}/`);
  }

  // 通用通配符：`**` 匹配任意字符（含 `/`），`*` 匹配单路径段（不含 `/`）
  let regexSource = "^";
  for (let i = 0; i < normalized.length; i += 1) {
    if (normalized[i] === "*") {
      if (normalized[i + 1] === "*") {
        regexSource += ".*";
        i += 1;
      } else {
        regexSource += "[^/]+";
      }
    } else {
      regexSource += escapeRegExp(normalized[i]!);
    }
  }
  regexSource += "$";
  return new RegExp(regexSource).test(pathname);
}

function matchPathString(pathname: string, pattern: string): boolean {
  if (pattern.includes("*")) {
    return matchWildcardPath(pathname, pattern);
  }
  const normalized = pattern.replace(/\/+$/, "") || "/";
  return normalized === "/" || pathname === normalized || pathname.startsWith(`${normalized}/`);
}

function matchersOf<C extends HonoContextLike>(policy: XltHonoRoutePolicy<C>): XltHonoMatcher<C>[] {
  return Array.isArray(policy.match) ? policy.match : [policy.match];
}

/**
 * 判断单条路由策略是否命中当前 Hono 请求（method 与路径/断言均匹配才命中）。
 */
export function matchHonoPolicy<C extends HonoContextLike>(
  c: C,
  policy: XltHonoRoutePolicy<C>,
): boolean {
  if (policy.methods?.length) {
    const method = (c.req.method ?? "GET").toUpperCase();
    const allowed = policy.methods.map((m) => m.toUpperCase());
    if (!allowed.includes(method) && !(method === "HEAD" && allowed.includes("GET"))) {
      return false;
    }
  }

  const pathname = extractPathname(c);

  return matchersOf(policy).some((matcher) => {
    if (typeof matcher === "function") return matcher(c);
    if (typeof matcher === "string") return matchPathString(pathname, matcher);
    return new RegExp(matcher.source, matcher.flags).test(pathname);
  });
}

/**
 * 合并两段路由鉴权元数据：
 * - `ignore` / `requireLogin` / `safeBusiness` 等简单字段：后者覆盖前者
 * - `permissions` / `roles`：两者都存在时合并列表，mode 取后者
 */
export function mergeRouteAuthMeta(
  base: XltHonoRouteAuthMeta,
  next: XltHonoRouteAuthMeta,
): XltHonoRouteAuthMeta {
  const merged: XltHonoRouteAuthMeta = { ...base, ...next };

  if (base.permissions && next.permissions) {
    merged.permissions = {
      list: [...base.permissions.list, ...next.permissions.list],
      mode: next.permissions.mode,
    };
  }

  if (base.roles && next.roles) {
    merged.roles = {
      list: [...base.roles.list, ...next.roles.list],
      mode: next.roles.mode,
    };
  }

  return merged;
}

/**
 * 解析当前请求命中的 `ignorePaths` 与 `policies`，生成合并后的路由鉴权元数据。
 */
export function resolveHonoRouteAuthMeta<C extends HonoContextLike>(
  c: C,
  options: Pick<XltHonoMiddlewareOptions<C>, "ignorePaths" | "policies"> = {},
): XltHonoRouteAuthMeta {
  const policies: XltHonoRoutePolicy<C>[] = [
    ...(options.ignorePaths ?? []).map((match) => ({ match, ignore: true })),
    ...(options.policies ?? []),
  ];

  return policies.reduce<XltHonoRouteAuthMeta>((meta, policy) => {
    if (!matchHonoPolicy(c, policy)) return meta;
    const { match: _match, methods: _methods, ...nextMeta } = policy;
    return mergeRouteAuthMeta(meta, nextMeta);
  }, {});
}

/**
 * 判断当前请求是否需要执行登录校验：
 * - 黑名单模式（`defaultCheck === true`）：除 `ignore: true` 外全部校验
 * - 白名单模式（`defaultCheck === false`）：仅校验声明了 `requireLogin` / 权限 / 角色 / 二级认证的路由
 */
export function shouldCheckLogin(meta: XltHonoRouteAuthMeta, defaultCheck: boolean): boolean {
  if (defaultCheck) {
    return !meta.ignore;
  }
  return Boolean(
    meta.requireLogin || meta.permissions || meta.roles || meta.safeBusiness !== undefined,
  );
}
