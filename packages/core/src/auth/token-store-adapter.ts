import type { DeviceInfo, XltTokenConfig } from "../config/xlt-token-config.js";
import type { XltTokenKeys } from "../config/xlt-token-keys.js";
import { NotLoginType } from "../const/index.js";
import { keepTtl, type XltTokenStore } from "../store/xlt-token-store.interface.js";
import {
  getStoreValue,
  replaceStoreValueKeepingTtl,
  setStoreValue,
  touchStoreValue,
} from "../store/store-helpers.js";
import type { TokenStrategy } from "../token/token-strategy.interface.js";

export interface TokenResolutionResult {
  ok: boolean;
  loginId?: string;
  token?: string;
  reason?: NotLoginType;
}

export interface RefreshTokenCheck {
  ok: boolean;
  jti?: string;
}

/**
 * 内部 Token 存储适配器：收敛 UUID 与 JWT 双模式的底层读写、黑名单与续签差异。
 */
export class TokenStoreAdapter {
  constructor(
    private readonly config: XltTokenConfig,
    private readonly store: XltTokenStore,
    private readonly strategy: TokenStrategy,
    private readonly keys: XltTokenKeys,
  ) {}

  isJwtMode(): boolean {
    return this.strategy.kind === "jwt";
  }

  extractJwtPayload(token: string): { sub?: string; jti?: string } | null {
    try {
      return this.strategy.verifyToken(token) as { sub?: string; jti?: string };
    } catch {
      return null;
    }
  }

  async extractJwtPayloadAsync(token: string): Promise<{ sub?: string; jti?: string } | null> {
    try {
      const payload = this.strategy.verifyTokenAsync
        ? await this.strategy.verifyTokenAsync(token)
        : this.strategy.verifyToken(token);
      return payload as { sub?: string; jti?: string };
    } catch {
      return null;
    }
  }

  extractJwtKid(token: string): string | null {
    if (this.strategy.extractKid) {
      try {
        const kid = this.strategy.extractKid(token);
        if (typeof kid === "string" && kid.length > 0) {
          return kid;
        }
      } catch {
        // 回退到标准 JWT header base64url 解码
      }
    }

    const dotIndex = token.indexOf(".");
    if (dotIndex <= 0) return null;
    try {
      const headerJson = Buffer.from(token.slice(0, dotIndex), "base64url").toString("utf8");
      const header = JSON.parse(headerJson) as { kid?: unknown };
      return typeof header?.kid === "string" && header.kid.length > 0 ? header.kid : null;
    } catch {
      return null;
    }
  }

  async isJwtKidRevoked(kid: string): Promise<boolean> {
    if (!kid) return false;
    return (await getStoreValue(this.store, this.keys.jwtKidRevokedKey(kid))) !== null;
  }

  async isTokenKidRevoked(token: string): Promise<boolean> {
    const kid = this.extractJwtKid(token);
    if (!kid) return false;
    return this.isJwtKidRevoked(kid);
  }

  async persistToken(
    loginId: string,
    device: string,
    token: string,
    timeoutSec: number,
  ): Promise<void> {
    const sessionKey = this.keys.sessionKey(loginId, device);

    if (this.isJwtMode()) {
      const verified = this.strategy.verifyTokenAsync
        ? await this.strategy.verifyTokenAsync(token)
        : this.strategy.verifyToken(token);
      const { jti } = verified as { jti: string };
      await setStoreValue(this.store, sessionKey, jti, timeoutSec);
      if (this.config.activeTimeout > 0) {
        await setStoreValue(
          this.store,
          this.keys.lastActiveKey(jti),
          String(Date.now()),
          timeoutSec,
        );
      }
      return;
    }

    await setStoreValue(this.store, this.keys.tokenKey(token), loginId, timeoutSec);
    await setStoreValue(this.store, sessionKey, token, timeoutSec);
    if (this.config.activeTimeout > 0) {
      await setStoreValue(
        this.store,
        this.keys.lastActiveKey(token),
        String(Date.now()),
        timeoutSec,
      );
    }
  }

  async resolveReusableToken(
    loginId: string,
    device: string,
    oldSessionValue: string,
    deviceList: DeviceInfo[],
  ): Promise<string | null> {
    if (this.isJwtMode()) {
      const reusable = deviceList.find((d) => d.device === device)?.token;
      if (!reusable) return null;
      if (await this.isTokenKidRevoked(reusable)) return null;
      const payload = await this.extractJwtPayloadAsync(reusable);
      if (!payload?.jti) return null;
      const blacklisted = await getStoreValue(this.store, this.keys.jwtBlacklistKey(payload.jti));
      return blacklisted ? null : reusable;
    }

    const mappedLoginId = await getStoreValue(this.store, this.keys.tokenKey(oldSessionValue));
    return mappedLoginId === loginId ? oldSessionValue : null;
  }

  async resolveToken(token: string): Promise<TokenResolutionResult> {
    if (this.isJwtMode()) {
      return this.resolveJwtToken(token);
    }
    return this.resolveOpaqueToken(token);
  }

  async getLoginIdByToken(token: string): Promise<string | null> {
    if (!token) return null;

    if (this.isJwtMode()) {
      if (await this.isTokenKidRevoked(token)) return null;
      const payload = await this.extractJwtPayloadAsync(token);
      if (!payload?.sub || !payload.jti) return null;
      const blacklisted = await getStoreValue(this.store, this.keys.jwtBlacklistKey(payload.jti));
      return blacklisted ? null : payload.sub;
    }

    const value = await getStoreValue(this.store, this.keys.tokenKey(token));
    if (!value || value === NotLoginType.KICK_OUT || value === NotLoginType.BE_REPLACED) {
      return null;
    }
    return value;
  }

  async checkTokenActiveForRefresh(token: string): Promise<RefreshTokenCheck> {
    if (this.isJwtMode()) {
      if (await this.isTokenKidRevoked(token)) return { ok: false };
      const payload = await this.extractJwtPayloadAsync(token);
      if (!payload?.sub || !payload.jti) return { ok: false };
      const blacklisted = await getStoreValue(this.store, this.keys.jwtBlacklistKey(payload.jti));
      return blacklisted ? { ok: false } : { ok: true, jti: payload.jti };
    }

    const loginId = await getStoreValue(this.store, this.keys.tokenKey(token));
    if (!loginId || loginId === NotLoginType.KICK_OUT || loginId === NotLoginType.BE_REPLACED) {
      return { ok: false };
    }
    return { ok: true };
  }

  async markSessionValueRevoked(sessionValue: string, reason: NotLoginType): Promise<void> {
    if (this.isJwtMode()) {
      await setStoreValue(
        this.store,
        this.keys.jwtBlacklistKey(sessionValue),
        reason,
        this.config.timeout,
      );
      return;
    }

    await replaceStoreValueKeepingTtl(this.store, this.keys.tokenKey(sessionValue), reason);
  }

  async deleteSessionValue(sessionValue: string): Promise<void> {
    if (this.isJwtMode()) {
      await setStoreValue(
        this.store,
        this.keys.jwtBlacklistKey(sessionValue),
        NotLoginType.INVALID_TOKEN,
        this.config.timeout,
      );
      return;
    }

    await this.store.delete(this.keys.tokenKey(sessionValue));
  }

  async revokeFullToken(
    token: string,
    reason: NotLoginType,
    timeoutSec: number = this.config.timeout,
  ): Promise<void> {
    if (this.isJwtMode()) {
      const payload = await this.extractJwtPayloadAsync(token);
      if (!payload?.jti) return;
      await setStoreValue(this.store, this.keys.jwtBlacklistKey(payload.jti), reason, timeoutSec);
      return;
    }

    const key = this.keys.tokenKey(token);
    const current = await getStoreValue(this.store, key);
    if (current !== null) {
      await this.store.compareAndSet(key, current, reason, keepTtl());
    }
  }

  async deleteFullToken(token: string): Promise<string | null> {
    if (this.isJwtMode()) {
      const payload = await this.extractJwtPayloadAsync(token);
      if (!payload?.sub || !payload.jti) return null;
      await setStoreValue(
        this.store,
        this.keys.jwtBlacklistKey(payload.jti),
        NotLoginType.INVALID_TOKEN,
        this.config.timeout,
      );
      if (this.config.activeTimeout > 0) {
        await this.store.delete(this.keys.lastActiveKey(payload.jti));
      }
      return payload.sub;
    }

    const loginId = await getStoreValue(this.store, this.keys.tokenKey(token));
    if (!loginId) return null;

    await this.store.delete(this.keys.tokenKey(token));
    await this.store.delete(this.keys.lastActiveKey(token));
    return loginId;
  }

  async renewTimeout(
    token: string,
    timeoutSec: number,
    getDeviceList: (loginId: string) => Promise<DeviceInfo[]>,
  ): Promise<boolean | null> {
    if (this.isJwtMode()) {
      if (await this.isTokenKidRevoked(token)) return null;
      const payload = await this.extractJwtPayloadAsync(token);
      if (!payload?.sub || !payload.jti) return null;

      const blacklisted = await getStoreValue(this.store, this.keys.jwtBlacklistKey(payload.jti));
      if (blacklisted) return null;

      const list = await getDeviceList(payload.sub);
      const device = list.find((d) => d.token === token)?.device ?? "default";
      await touchStoreValue(this.store, this.keys.sessionKey(payload.sub, device), timeoutSec);

      if (this.config.activeTimeout > 0) {
        await touchStoreValue(this.store, this.keys.lastActiveKey(payload.jti), timeoutSec);
      }
      return true;
    }

    const loginId = await getStoreValue(this.store, this.keys.tokenKey(token));
    if (!loginId) return null;

    await touchStoreValue(this.store, this.keys.tokenKey(token), timeoutSec);
    const info = (await getDeviceList(loginId)).find((entry) => entry.token === token);
    if (!info) throw new Error("Token device session is missing");
    await touchStoreValue(this.store, this.keys.sessionKey(loginId, info.device), timeoutSec);

    if (this.config.activeTimeout > 0) {
      await touchStoreValue(this.store, this.keys.lastActiveKey(token), timeoutSec);
    }
    return true;
  }

  private async resolveOpaqueToken(token: string): Promise<TokenResolutionResult> {
    const loginId = await getStoreValue(this.store, this.keys.tokenKey(token));
    if (!loginId) return { ok: false, reason: NotLoginType.INVALID_TOKEN, token };
    if (loginId === NotLoginType.BE_REPLACED) {
      return { ok: false, reason: NotLoginType.BE_REPLACED, token };
    }
    if (loginId === NotLoginType.KICK_OUT) {
      return { ok: false, reason: NotLoginType.KICK_OUT, token };
    }

    const activeCheck = await this.checkAndTouchActiveTimeout(
      this.keys.lastActiveKey(token),
      token,
    );
    if (activeCheck) return activeCheck;

    return { ok: true, loginId, token };
  }

  private async resolveJwtToken(token: string): Promise<TokenResolutionResult> {
    if (await this.isTokenKidRevoked(token)) {
      return { ok: false, reason: NotLoginType.INVALID_TOKEN, token };
    }

    const payload = await this.extractJwtPayloadAsync(token);
    if (!payload?.sub || !payload.jti) {
      return { ok: false, reason: NotLoginType.INVALID_TOKEN, token };
    }

    const blacklisted = await getStoreValue(this.store, this.keys.jwtBlacklistKey(payload.jti));
    if (blacklisted === NotLoginType.KICK_OUT) {
      return { ok: false, reason: NotLoginType.KICK_OUT, token };
    }
    if (blacklisted === NotLoginType.BE_REPLACED) {
      return { ok: false, reason: NotLoginType.BE_REPLACED, token };
    }
    if (blacklisted) return { ok: false, reason: NotLoginType.INVALID_TOKEN, token };

    const activeCheck = await this.checkAndTouchActiveTimeout(
      this.keys.lastActiveKey(payload.jti),
      token,
    );
    if (activeCheck) return activeCheck;

    return { ok: true, loginId: payload.sub, token };
  }

  private async checkAndTouchActiveTimeout(
    lastActiveKey: string,
    token: string,
  ): Promise<TokenResolutionResult | null> {
    if (this.config.activeTimeout <= 0) return null;

    const lastStr = await getStoreValue(this.store, lastActiveKey);
    if (!lastStr) return { ok: false, reason: NotLoginType.TOKEN_FREEZE, token };

    const idle = (Date.now() - Number(lastStr)) / 1000;
    if (idle > this.config.activeTimeout) {
      return { ok: false, reason: NotLoginType.TOKEN_TIMEOUT, token };
    }

    await replaceStoreValueKeepingTtl(this.store, lastActiveKey, String(Date.now()));
    return null;
  }
}
