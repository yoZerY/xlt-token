import {
  finiteTtl,
  keepTtl,
  persistentTtl,
  type StoreTtl,
  type XltTokenStore,
} from "./xlt-token-store.interface.js";

export function ttlFromSeconds(seconds: number): StoreTtl {
  return seconds === -1 ? persistentTtl() : finiteTtl(seconds);
}

export async function getStoreValue(store: XltTokenStore, key: string): Promise<string | null> {
  return (await store.get(key))?.value ?? null;
}

export async function hasStoreValue(store: XltTokenStore, key: string): Promise<boolean> {
  return (await store.get(key)) !== null;
}

export async function setStoreValue(
  store: XltTokenStore,
  key: string,
  value: string,
  timeoutSec: number,
): Promise<void> {
  await store.set(key, value, ttlFromSeconds(timeoutSec));
}

export async function replaceStoreValueKeepingTtl(
  store: XltTokenStore,
  key: string,
  value: string,
): Promise<void> {
  const current = await getStoreValue(store, key);
  if (current === null) {
    throw new Error(`key not found: ${key}`);
  }
  await store.compareAndSet(key, current, value, keepTtl());
}

export async function touchStoreValue(
  store: XltTokenStore,
  key: string,
  timeoutSec: number,
): Promise<void> {
  const touched = await store.touch(key, ttlFromSeconds(timeoutSec));
  if (!touched) {
    throw new Error(`key not found: ${key}`);
  }
}

export async function scanStoreKeys(store: XltTokenStore, pattern: string): Promise<string[]> {
  const keys: string[] = [];
  let cursor: string | null = null;

  do {
    const result = await store.scan(pattern, { cursor, count: 100 });
    keys.push(...result.keys);
    cursor = result.cursor;
  } while (cursor !== null);

  return keys;
}

export interface CasRetryOptions {
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  operation?: string;
}

export const DEFAULT_CAS_MAX_RETRIES = 20;
export const DEFAULT_CAS_BASE_DELAY_MS = 2;
export const DEFAULT_CAS_MAX_DELAY_MS = 50;

export async function runWithCasRetry(
  attemptFn: () => Promise<boolean>,
  options: CasRetryOptions = {},
): Promise<void> {
  const maxRetries = Math.max(1, options.maxRetries ?? DEFAULT_CAS_MAX_RETRIES);
  const baseDelayMs = Math.max(0, options.baseDelayMs ?? DEFAULT_CAS_BASE_DELAY_MS);
  const maxDelayMs = Math.max(baseDelayMs, options.maxDelayMs ?? DEFAULT_CAS_MAX_DELAY_MS);

  for (let attempt = 0; attempt < maxRetries; attempt += 1) {
    if (await attemptFn()) return;

    if (attempt + 1 < maxRetries && baseDelayMs > 0) {
      const delayMs = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }

  const suffix = options.operation ? ` for ${options.operation}` : "";
  throw new Error(`CAS retry limit (${maxRetries}) exceeded${suffix}`);
}
