import { createPublicKey, type JsonWebKey, type KeyObject } from "node:crypto";
import type { XltAuditEvent, XltAuditEventType, XltEventSink } from "@xlt-token/core";
import type { Secret } from "jsonwebtoken";
import type { JwtAlgorithm } from "./jwt-config.js";

export type JwtAsymmetricAlgorithm = "RS256" | "RS384" | "RS512" | "ES256" | "ES384" | "ES512";

export interface JwtVerificationKey {
  kid: string;
  algorithm: JwtAlgorithm;
  verificationKey: Secret;
}

export type JwksHealthStatus = "uninitialized" | "healthy" | "degraded" | "unhealthy";

export interface JwksHealth {
  status: JwksHealthStatus;
  lastRefreshAt: number | null;
  lastSuccessAt: number | null;
  lastError: string | null;
  keyCount: number;
  graceKeyCount: number;
  stale: boolean;
}

export interface JwtKeySource {
  /** 同步读取当前缓存中的公钥（不触发网络请求） */
  getVerificationKeySync?(kid: string): JwtVerificationKey | undefined;
  /** 异步获取公钥（冷启动、缓存过期或未知 kid 时受控刷新） */
  getVerificationKey(kid: string): Promise<JwtVerificationKey | undefined>;
  /** 主动刷新公钥集合 */
  refresh?(): Promise<void>;
  /** 查询 KeySource 健康状态 */
  getHealth?(): JwksHealth;
  /** 释放后台定时器等资源 */
  dispose?(): void;
}

export interface JwksKeySource extends JwtKeySource {
  getVerificationKeySync(kid: string): JwtVerificationKey | undefined;
  getVerificationKey(kid: string): Promise<JwtVerificationKey | undefined>;
  refresh(): Promise<void>;
  getHealth(): JwksHealth;
  dispose(): void;
}

export interface JwksFetchResponseLike {
  ok: boolean;
  status: number;
  statusText?: string;
  json(): Promise<unknown>;
}

export type JwksFetchLike = (
  input: string | URL,
  init?: { signal?: AbortSignal; headers?: Record<string, string> },
) => Promise<JwksFetchResponseLike>;

export interface JwksKeySourceOptions {
  /** JWKS 端点 URL */
  url: string;
  /** 缓存 TTL（秒），默认 300 */
  cacheTtlSeconds?: number;
  /** 周期性自动刷新间隔（秒），默认关闭 */
  refreshIntervalSeconds?: number;
  /** 未知 kid miss 触发刷新的最小间隔（秒），防风暴保护，默认 10 */
  minRefreshIntervalSeconds?: number;
  /** 从 JWKS 移除后的旧 kid 宽限保留期（秒），默认 0 */
  removedKeyGraceSeconds?: number;
  /** 端点不可用时允许继续使用过期缓存的降级窗口（秒），默认 0 */
  staleIfErrorSeconds?: number;
  /** 单次拉取超时（毫秒），默认 5000 */
  requestTimeoutMs?: number;
  /** 自定义 fetch 实现（便于测试注入） */
  fetch?: JwksFetchLike;
  /** 审计事件接收器 */
  eventSink?: XltEventSink;
  /** 自定义时钟函数（毫秒），默认 Date.now */
  now?: () => number;
}

interface RawJwk extends Record<string, unknown> {
  kty?: unknown;
  kid?: unknown;
  alg?: unknown;
  use?: unknown;
  crv?: unknown;
}

interface GraceKeyEntry {
  key: JwtVerificationKey;
  expiresAt: number;
}

type RefreshTrigger = "init" | "ttl" | "miss" | "interval" | "manual";

const ASYMMETRIC_ALGORITHMS = new Set<JwtAsymmetricAlgorithm>([
  "RS256",
  "RS384",
  "RS512",
  "ES256",
  "ES384",
  "ES512",
]);

const EC_CURVE_BY_ALG: Record<"ES256" | "ES384" | "ES512", string> = {
  ES256: "P-256",
  ES384: "P-384",
  ES512: "P-521",
};

export function createJwksKeySource(options: JwksKeySourceOptions): JwksKeySource {
  if (!options?.url || typeof options.url !== "string") {
    throw new Error("JWKS url is required");
  }
  const parsedUrl = parseJwksUrl(options.url);
  const auditSource = `${parsedUrl.origin}${parsedUrl.pathname}`;

  const cacheTtlSeconds = assertPositiveNumber(options.cacheTtlSeconds ?? 300, "cacheTtlSeconds");
  const minRefreshIntervalSeconds = assertNonNegativeNumber(
    options.minRefreshIntervalSeconds ?? 10,
    "minRefreshIntervalSeconds",
  );
  const removedKeyGraceSeconds = assertNonNegativeNumber(
    options.removedKeyGraceSeconds ?? 0,
    "removedKeyGraceSeconds",
  );
  const staleIfErrorSeconds = assertNonNegativeNumber(
    options.staleIfErrorSeconds ?? 0,
    "staleIfErrorSeconds",
  );
  const requestTimeoutMs = assertPositiveNumber(
    options.requestTimeoutMs ?? 5000,
    "requestTimeoutMs",
  );
  const refreshIntervalSeconds =
    options.refreshIntervalSeconds !== undefined
      ? assertPositiveNumber(options.refreshIntervalSeconds, "refreshIntervalSeconds")
      : undefined;

  const fetchImpl: JwksFetchLike =
    options.fetch ??
    ((input, init) => {
      if (typeof globalThis.fetch !== "function") {
        throw new Error("Global fetch is not available in this runtime");
      }
      return globalThis.fetch(input, init);
    });
  const now = options.now ?? (() => Date.now());
  const eventSink = options.eventSink;

  let activeKeys = new Map<string, JwtVerificationKey>();
  const graceKeys = new Map<string, GraceKeyEntry>();
  let hasLoadedOnce = false;
  let cacheExpiresAt = 0;
  let lastRefreshAt: number | null = null;
  let lastSuccessAt: number | null = null;
  let lastError: string | null = null;
  let inFlightRefresh: Promise<void> | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let disposed = false;

  function emitAuditEvent(
    type: XltAuditEventType,
    event: Omit<XltAuditEvent, "schemaVersion" | "type" | "occurredAt">,
  ): void {
    if (!eventSink?.emit) return;
    const payload: XltAuditEvent = {
      schemaVersion: 1,
      type,
      occurredAt: now(),
      ...event,
    };
    try {
      const result = eventSink.emit(payload);
      if (result instanceof Promise) {
        result.catch((err) => console.error(`[xlt-token] event ${type} error:`, err));
      }
    } catch (err) {
      console.error(`[xlt-token] event ${type} error:`, err);
    }
  }

  function pruneGraceKeys(nowMs: number): void {
    for (const [kid, entry] of graceKeys.entries()) {
      if (entry.expiresAt <= nowMs) {
        graceKeys.delete(kid);
      }
    }
  }

  function isWithinFreshWindow(nowMs: number): boolean {
    return hasLoadedOnce && nowMs < cacheExpiresAt;
  }

  function isWithinStaleWindow(nowMs: number): boolean {
    return (
      hasLoadedOnce &&
      staleIfErrorSeconds > 0 &&
      nowMs < cacheExpiresAt + staleIfErrorSeconds * 1000
    );
  }

  function lookupCachedKey(kid: string, nowMs: number): JwtVerificationKey | undefined {
    if (!isWithinFreshWindow(nowMs) && !isWithinStaleWindow(nowMs)) {
      return undefined;
    }
    pruneGraceKeys(nowMs);
    return activeKeys.get(kid) ?? graceKeys.get(kid)?.key;
  }

  async function refreshInternal(trigger: RefreshTrigger): Promise<void> {
    if (inFlightRefresh) {
      return inFlightRefresh;
    }

    const promise = (async () => {
      lastRefreshAt = now();
      const controller = new AbortController();
      const timeoutHandle = setTimeout(() => {
        controller.abort();
      }, requestTimeoutMs);
      timeoutHandle.unref?.();

      try {
        const res = await fetchImpl(options.url, {
          signal: controller.signal,
          headers: { accept: "application/json" },
        });
        if (!res.ok) {
          throw new Error(`JWKS fetch failed with HTTP ${res.status}`);
        }
        const body = await res.json();
        const nextKeys = parseJwksDocument(body);

        const completedAt = now();
        const addedKids: string[] = [];
        const removedEntries: JwtVerificationKey[] = [];

        for (const kid of nextKeys.keys()) {
          if (!activeKeys.has(kid)) {
            addedKids.push(kid);
          }
          graceKeys.delete(kid);
        }

        for (const [oldKid, oldKey] of activeKeys.entries()) {
          if (!nextKeys.has(oldKid)) {
            removedEntries.push(oldKey);
            if (removedKeyGraceSeconds > 0) {
              graceKeys.set(oldKid, {
                key: oldKey,
                expiresAt: completedAt + removedKeyGraceSeconds * 1000,
              });
            }
          }
        }

        activeKeys = nextKeys;
        hasLoadedOnce = true;
        lastSuccessAt = completedAt;
        cacheExpiresAt = completedAt + cacheTtlSeconds * 1000;
        lastError = null;
        pruneGraceKeys(completedAt);

        const removedKids = removedEntries.map((entry) => entry.kid);
        emitAuditEvent("key.jwks_refreshed", {
          action: "refresh",
          outcome: "success",
          source: auditSource,
          keyCount: activeKeys.size,
          addedKids,
          removedKids,
          reason: trigger,
        });

        for (const removed of removedEntries) {
          emitAuditEvent("key.jwks_key_removed", {
            kid: removed.kid,
            algorithm: removed.algorithm,
            action: "remove",
            outcome: "success",
            source: auditSource,
            reason: removedKeyGraceSeconds > 0 ? "GRACE_PERIOD" : "REMOVED",
          });
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        lastError = message;
        const degraded = isWithinFreshWindow(now()) || isWithinStaleWindow(now());
        emitAuditEvent("key.jwks_refresh_failed", {
          action: "refresh",
          outcome: degraded ? "degraded" : "failure",
          source: auditSource,
          keyCount: activeKeys.size,
          reason: message,
        });
        throw err;
      } finally {
        clearTimeout(timeoutHandle);
      }
    })();

    inFlightRefresh = promise;
    try {
      await promise;
    } finally {
      if (inFlightRefresh === promise) {
        inFlightRefresh = null;
      }
    }
  }

  if (refreshIntervalSeconds !== undefined) {
    timer = setInterval(() => {
      if (disposed) return;
      void refreshInternal("interval").catch(() => {
        // 刷新失败已记录在健康状态与审计事件中，避免后台未捕获异常
      });
    }, refreshIntervalSeconds * 1000);
    timer.unref?.();
  }

  return {
    getVerificationKeySync(kid: string): JwtVerificationKey | undefined {
      if (!kid) return undefined;
      return lookupCachedKey(kid, now());
    },

    async getVerificationKey(kid: string): Promise<JwtVerificationKey | undefined> {
      if (!kid) return undefined;

      const nowMs = now();
      if (isWithinFreshWindow(nowMs)) {
        pruneGraceKeys(nowMs);
        const cached = activeKeys.get(kid) ?? graceKeys.get(kid)?.key;
        if (cached) {
          return cached;
        }

        // 未知 kid miss：若已有在途刷新则单飞复用；否则受最小刷新间隔约束触发一次刷新
        if (inFlightRefresh) {
          try {
            await inFlightRefresh;
          } catch {
            // 若缓存仍在有效/降级窗口内则继续按当前缓存判定
          }
          return lookupCachedKey(kid, now());
        }

        if (lastRefreshAt !== null && nowMs - lastRefreshAt < minRefreshIntervalSeconds * 1000) {
          return undefined;
        }

        try {
          await refreshInternal("miss");
        } catch (err) {
          if (!isWithinFreshWindow(now()) && !isWithinStaleWindow(now())) {
            throw err;
          }
        }
        return lookupCachedKey(kid, now());
      }

      // 冷启动或缓存 TTL 已过期
      try {
        await refreshInternal(hasLoadedOnce ? "ttl" : "init");
      } catch (err) {
        if (!hasLoadedOnce || !isWithinStaleWindow(now())) {
          throw err;
        }
      }

      return lookupCachedKey(kid, now());
    },

    async refresh(): Promise<void> {
      await refreshInternal("manual");
    },

    getHealth(): JwksHealth {
      const nowMs = now();
      pruneGraceKeys(nowMs);

      if (!hasLoadedOnce) {
        return {
          status: lastError ? "unhealthy" : "uninitialized",
          lastRefreshAt,
          lastSuccessAt,
          lastError,
          keyCount: 0,
          graceKeyCount: 0,
          stale: false,
        };
      }

      if (nowMs < cacheExpiresAt) {
        return {
          status: lastError ? "degraded" : "healthy",
          lastRefreshAt,
          lastSuccessAt,
          lastError,
          keyCount: activeKeys.size,
          graceKeyCount: graceKeys.size,
          stale: false,
        };
      }

      if (isWithinStaleWindow(nowMs)) {
        return {
          status: "degraded",
          lastRefreshAt,
          lastSuccessAt,
          lastError,
          keyCount: activeKeys.size,
          graceKeyCount: graceKeys.size,
          stale: true,
        };
      }

      return {
        status: "unhealthy",
        lastRefreshAt,
        lastSuccessAt,
        lastError,
        keyCount: activeKeys.size,
        graceKeyCount: graceKeys.size,
        stale: true,
      };
    },

    dispose(): void {
      disposed = true;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    },
  };
}

function parseJwksDocument(body: unknown): Map<string, JwtVerificationKey> {
  if (!body || typeof body !== "object" || !Array.isArray((body as { keys?: unknown }).keys)) {
    throw new Error("Invalid JWKS response: expected object with keys array");
  }

  const rawKeys = (body as { keys: unknown[] }).keys;
  const result = new Map<string, JwtVerificationKey>();

  for (const item of rawKeys) {
    if (!item || typeof item !== "object") {
      throw new Error("Invalid JWK entry in JWKS response");
    }
    const jwk = item as RawJwk;
    const parsed = parseAndValidateJwk(jwk);
    if (!parsed) {
      continue;
    }
    if (result.has(parsed.kid)) {
      throw new Error(`JWKS contains duplicated kid "${parsed.kid}"`);
    }
    result.set(parsed.kid, parsed);
  }

  return result;
}

function parseAndValidateJwk(jwk: RawJwk): JwtVerificationKey | null {
  const kty = jwk.kty;
  const alg = jwk.alg;

  // 严格拒绝任何对称密钥或 HMAC 算法（无论 use 为何）
  if (kty === "oct") {
    throw new Error('JWKS contains forbidden symmetric key (kty="oct")');
  }
  if (typeof alg === "string" && alg.startsWith("HS")) {
    throw new Error(`JWKS contains forbidden HMAC algorithm "${alg}"`);
  }

  if (kty !== "RSA" && kty !== "EC") {
    throw new Error(`JWKS contains unsupported key type "${String(kty)}"`);
  }

  // 非签名用途（如 use="enc"）的合规非对称密钥跳过装载
  if (jwk.use !== undefined && jwk.use !== "sig") {
    return null;
  }

  if (typeof jwk.kid !== "string" || !jwk.kid.trim()) {
    throw new Error("JWKS key is missing valid kid");
  }

  if (typeof alg !== "string" || !ASYMMETRIC_ALGORITHMS.has(alg as JwtAsymmetricAlgorithm)) {
    throw new Error(`JWKS key "${jwk.kid}" has unsupported algorithm "${String(alg)}"`);
  }

  const algorithm = alg as JwtAsymmetricAlgorithm;
  if (algorithm.startsWith("RS") && kty !== "RSA") {
    throw new Error(`JWKS key "${jwk.kid}" algorithm "${algorithm}" requires kty="RSA"`);
  }
  if (algorithm.startsWith("ES")) {
    if (kty !== "EC") {
      throw new Error(`JWKS key "${jwk.kid}" algorithm "${algorithm}" requires kty="EC"`);
    }
    const expectedCurve = EC_CURVE_BY_ALG[algorithm as "ES256" | "ES384" | "ES512"];
    if (jwk.crv !== expectedCurve) {
      throw new Error(
        `JWKS key "${jwk.kid}" algorithm "${algorithm}" requires curve "${expectedCurve}"`,
      );
    }
  }

  let publicKey: KeyObject;
  try {
    publicKey = createPublicKey({ key: jwk as JsonWebKey, format: "jwk" });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw Object.assign(new Error(`Failed to import JWKS key "${jwk.kid}": ${detail}`), {
      cause: err,
    });
  }

  if (publicKey.type !== "public") {
    throw new Error(`JWKS key "${jwk.kid}" did not produce a public key`);
  }

  return {
    kid: jwk.kid,
    algorithm,
    verificationKey: publicKey,
  };
}

function parseJwksUrl(rawUrl: string): URL {
  try {
    return new URL(rawUrl);
  } catch {
    throw new Error(`Invalid JWKS url "${rawUrl}"`);
  }
}

function assertPositiveNumber(value: number, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new Error(`JWKS option "${field}" must be a positive number`);
  }
  return value;
}

function assertNonNegativeNumber(value: number, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error(`JWKS option "${field}" must be a non-negative number`);
  }
  return value;
}
