import type { DurationInput, XltTokenConfig } from "../config/xlt-token-config.js";
import type { XltTokenKeys } from "../config/xlt-token-keys.js";
import { NotSafeException } from "../exceptions/not-safe.exception.js";
import type { XltTokenStore } from "../store/xlt-token-store.interface.js";
import { getStoreValue, hasStoreValue, setStoreValue } from "../store/store-helpers.js";
import { normalizeDuration } from "../time/duration.js";
import type { TokenStrategy } from "../token/token-strategy.interface.js";

/**
 * 内部二级认证（Safe）与临时 Token 管理器。
 */
export class SafeAndTempTokenManager {
  constructor(
    private readonly config: XltTokenConfig,
    private readonly store: XltTokenStore,
    private readonly strategy: TokenStrategy,
    private readonly keys: XltTokenKeys,
  ) {}

  async openSafe(token: string, business: string, timeout: DurationInput): Promise<void> {
    const safeKey = this.keys.safeKey(token, business);
    await setStoreValue(
      this.store,
      safeKey,
      String(Date.now()),
      normalizeDuration(timeout, { field: "timeout" }),
    );
  }

  async checkSafe(token: string, business: string): Promise<void> {
    const exists = await hasStoreValue(this.store, this.keys.safeKey(token, business));
    if (!exists) throw new NotSafeException(business);
  }

  async closeSafe(token: string, business: string): Promise<void> {
    await this.store.delete(this.keys.safeKey(token, business));
  }

  async createTempToken(value: string, timeout: DurationInput): Promise<string> {
    const tempToken = this.strategy.createToken("__temp__", this.config, { timeout });
    const tempTokenKey = this.keys.tempTokenKey(tempToken);
    await setStoreValue(
      this.store,
      tempTokenKey,
      value,
      normalizeDuration(timeout, { field: "timeout" }),
    );
    return tempToken;
  }

  async parseTempToken(tempToken: string): Promise<string | null> {
    return getStoreValue(this.store, this.keys.tempTokenKey(tempToken));
  }

  async deleteTempToken(tempToken: string): Promise<void> {
    await this.store.delete(this.keys.tempTokenKey(tempToken));
  }

  async consumeTempToken(tempToken: string): Promise<string | null> {
    const entry = await this.store.getAndDelete(this.keys.tempTokenKey(tempToken));
    if (!entry) return null;
    if (entry.expiresAt !== null && entry.expiresAt <= Date.now()) return null;
    return entry.value;
  }
}
