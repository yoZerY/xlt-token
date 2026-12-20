import type { HonoContextLike, HonoErrorStatusCode } from "../../src/types.js";

export interface MockHonoResponse {
  status: HonoErrorStatusCode;
  body: Record<string, unknown>;
}

export interface MockHonoContextOptions {
  path?: string;
  url?: string;
  method?: string;
  headers?: Record<string, string>;
  query?: Record<string, string>;
}

export interface MockHonoContext extends HonoContextLike {
  readonly responseHeaders: Record<string, string>;
  readonly variables: Map<string, unknown>;
  lastJson?: MockHonoResponse;
}

export function createMockHonoContext(options: MockHonoContextOptions = {}): MockHonoContext {
  const normalizedHeaders = new Map<string, string>();
  for (const [key, value] of Object.entries(options.headers ?? {})) {
    normalizedHeaders.set(key.toLowerCase(), value);
  }

  const queryParams = options.query ?? {};
  const responseHeaders: Record<string, string> = {};
  const variables = new Map<string, unknown>();

  const ctx: MockHonoContext = {
    req: {
      path: options.path ?? "/",
      url: options.url ?? `http://localhost${options.path ?? "/"}`,
      method: options.method ?? "GET",
      header: (name: string) => normalizedHeaders.get(name.toLowerCase()),
      query: (name: string) => queryParams[name],
    },
    responseHeaders,
    variables,
    header(name: string, value: string) {
      responseHeaders[name] = value;
    },
    get(key: string) {
      return variables.get(key);
    },
    set(key: string, value: unknown) {
      variables.set(key, value);
    },
    json(data: Record<string, unknown>, status: HonoErrorStatusCode = 400) {
      const response: MockHonoResponse = { status, body: data };
      ctx.lastJson = response;
      return response;
    },
  };

  return ctx;
}
