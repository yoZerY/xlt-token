// 核心引擎门面：协调 TokenStoreAdapter、SessionManager、TokenFamilyManager 与 SafeAndTempTokenManager
import { isNull, isUndefined } from "es-toolkit";
import { createHash } from "node:crypto";
import type { DeviceInfo, DurationInput, XltTokenConfig } from "../config/xlt-token-config.js";
import { XltTokenKeys } from "../config/xlt-token-keys.js";
import { NotLoginType } from "../const/index.js";
import type { XltAuditEvent, XltAuditEventType } from "../events/xlt-audit-event.js";
import type { XltEventSink } from "../events/xlt-event-sink.js";
import { NotLoginException } from "../exceptions/not-login.exception.js";
import type { HttpContext } from "../http/context.js";
import type { RefreshResult, RevokeResult, RevokeScope } from "../lifecycle/token-state.js";
import { XltSession } from "../session/xlt-session.js";
import type { XltTokenStore } from "../store/xlt-token-store.interface.js";
import { getStoreValue, setStoreValue } from "../store/store-helpers.js";
import { normalizeDuration } from "../time/duration.js";
import type { TokenStrategy } from "../token/token-strategy.interface.js";
import { SafeAndTempTokenManager } from "./safe-and-temp-token.js";
import {
  SessionManager,
  type SessionInfo,
  type SessionPage,
  type SessionQueryOptions,
} from "./session-manager.js";
import { TokenFamilyManager } from "./token-family-manager.js";
import { TokenStoreAdapter } from "./token-store-adapter.js";

export type { SessionInfo, SessionPage, SessionQueryOptions };

export interface AuthResult {
  ok: boolean;
  loginId?: string;
  token?: string;
  reason?: NotLoginType;
}

export class StpLogic {
  private readonly keys: XltTokenKeys;
  private readonly tokenStore: TokenStoreAdapter;
  private readonly sessions: SessionManager;
  private readonly families: TokenFamilyManager;
  private readonly safeAndTemp: SafeAndTempTokenManager;

  constructor(
    readonly config: XltTokenConfig,
    readonly store: XltTokenStore,
    readonly strategy: TokenStrategy,
    private eventSink: XltEventSink = {},
  ) {
    this.keys = new XltTokenKeys(this.config.tokenName);
    this.tokenStore = new TokenStoreAdapter(this.config, this.store, this.strategy, this.keys);
    this.sessions = new SessionManager(this.config, this.store, this.keys, fingerprintToken);
    this.families = new TokenFamilyManager(
      this.config,
      this.store,
      this.strategy,
      this.keys,
      this.tokenStore,
      this.sessions,
      (type, event) => this.emitAuditEvent(type, event),
      fingerprintToken,
    );
    this.safeAndTemp = new SafeAndTempTokenManager(
      this.config,
      this.store,
      this.strategy,
      this.keys,
    );
  }

  /**
   * 登录
   */
  async login(
    loginId: string | number,
    options: { timeout?: DurationInput; device?: string; token?: string; ip?: string } = {},
  ): Promise<string> {
    if (isNull(loginId) || isUndefined(loginId) || loginId === "") {
      throw new Error("invalid loginId");
    }

    const _loginId = String(loginId);
    if (_loginId.includes(":")) {
      throw new Error("invalid loginId");
    }

    const device = options.device ?? "default";
    const timeout = normalizeDuration(options.timeout ?? this.config.timeout, {
      field: "timeout",
      allowZero: true,
      allowNever: true,
    });

    const sessionKey = this.keys.sessionKey(_loginId, device);
    const oldToken = await getStoreValue(this.store, sessionKey);

    let replacedOldFullToken: string | undefined;
    let reusedToken = false;
    let token: string;

    if (!this.config.deviceConcurrent) {
      await this._kickoutAllDevices(_loginId);
      token = options.token ?? this.strategy.createToken(_loginId, this.config, { timeout });
    } else if (!this.config.isConcurrent) {
      if (oldToken) {
        replacedOldFullToken = await this._resolveAuditToken(_loginId, device, oldToken);
        await this._replacedToken(_loginId, oldToken, device);
      }
      token = options.token ?? this.strategy.createToken(_loginId, this.config, { timeout });
    } else if (this.config.isShare && oldToken) {
      const deviceList = this.tokenStore.isJwtMode() ? await this.getDeviceList(_loginId) : [];
      const reusable = await this.tokenStore.resolveReusableToken(
        _loginId,
        device,
        oldToken,
        deviceList,
      );
      if (reusable) {
        reusedToken = true;
        token = reusable;
      } else {
        token = options.token ?? this.strategy.createToken(_loginId, this.config, { timeout });
      }
    } else {
      token = options.token ?? this.strategy.createToken(_loginId, this.config, { timeout });
    }

    await this.tokenStore.persistToken(_loginId, device, token, timeout);

    // 更新全设备索引与 Token Family
    await this._addToSessionList(
      _loginId,
      { device, token, loginTime: Date.now(), ip: options.ip },
      timeout,
    );
    if (reusedToken) {
      await this.families.ensureFamily(_loginId, device, token);
    } else {
      await this.families.createFamily(_loginId, device, token);
    }

    this.emitAuditEvent("token.logged_in", {
      loginId: _loginId,
      device,
      tokenFingerprint: fingerprintToken(token),
    });
    if (replacedOldFullToken) {
      this.emitAuditEvent("token.replaced", {
        loginId: _loginId,
        device,
        previousTokenFingerprint: fingerprintToken(replacedOldFullToken),
        nextTokenFingerprint: fingerprintToken(token),
      });
    }

    return token;
  }

  /**
   * 添加到 session-list
   */
  async _addToSessionList(
    loginId: string,
    info: DeviceInfo,
    timeout: DurationInput,
  ): Promise<void> {
    await this.sessions.addToSessionList(loginId, info, timeout);
  }

  /**
   * 踢掉所有设备
   */
  async _kickoutAllDevices(loginId: string): Promise<void> {
    const list = await this.getDeviceList(loginId);
    if (list.length === 0) return;

    for (const deviceInfo of list) {
      await this.tokenStore.revokeFullToken(deviceInfo.token, NotLoginType.KICK_OUT);
      await this.store.delete(this.keys.sessionKey(loginId, deviceInfo.device));
    }
    await this.store.delete(this.keys.sessionListKey(loginId));
    await this.sessions.removeFromOnlineIndex(loginId);
  }

  /**
   * 被顶下线
   */
  async _replacedToken(
    loginId: string,
    oldSessionValue: string,
    device = "default",
  ): Promise<void> {
    await this.tokenStore.markSessionValueRevoked(oldSessionValue, NotLoginType.BE_REPLACED);
    await this.store.delete(this.keys.sessionKey(loginId, device));
    await this.sessions.writeOfflineRecord(oldSessionValue, NotLoginType.BE_REPLACED);
  }

  /**
   * 打开二级认证窗口
   */
  async openSafe(token: string, business: string, timeout: DurationInput): Promise<void> {
    await this.safeAndTemp.openSafe(token, business, timeout);
  }

  /**
   * 检查二级认证是否有效
   */
  async checkSafe(token: string, business: string): Promise<void> {
    await this.safeAndTemp.checkSafe(token, business);
  }

  /**
   * 主动关闭二级认证
   */
  async closeSafe(token: string, business: string): Promise<void> {
    await this.safeAndTemp.closeSafe(token, business);
  }

  /**
   * 创建临时 token
   */
  async createTempToken(value: string, timeout: DurationInput): Promise<string> {
    return this.safeAndTemp.createTempToken(value, timeout);
  }

  /**
   * 解析临时 token
   */
  async parseTempToken(tempToken: string): Promise<string | null> {
    return this.safeAndTemp.parseTempToken(tempToken);
  }

  /**
   * 销毁临时 token
   */
  async deleteTempToken(tempToken: string): Promise<void> {
    await this.safeAndTemp.deleteTempToken(tempToken);
  }

  /**
   * 原子消费临时 token：读取关联业务值并在同一原子操作中销毁记录
   */
  async consumeTempToken(tempToken: string): Promise<string | null> {
    return this.safeAndTemp.consumeTempToken(tempToken);
  }

  /**
   * 获取 token 值
   */
  async getTokenValue(ctx: HttpContext): Promise<string | null> {
    if (this.config.isReadHeader) {
      const raw = ctx.headers.get(this.config.tokenName.toLowerCase());
      if (raw) {
        let value = raw;
        if (this.config.tokenPrefix && value.startsWith(this.config.tokenPrefix)) {
          value = value.slice(this.config.tokenPrefix.length);
        }
        return value.trim();
      }
    }
    if (this.config.isReadCookie) {
      const cookie = ctx.cookies.get(this.config.tokenName);
      if (cookie) return cookie;
    }
    if (this.config.isReadQuery) {
      return ctx.query.get(this.config.tokenName);
    }
    return null;
  }

  /**
   * 是否登录
   */
  async isLogin(ctx: HttpContext): Promise<boolean> {
    const result = await this._resolveLoginId(ctx);
    return result.ok;
  }

  /**
   * 检查登录
   */
  async checkLogin(ctx: HttpContext): Promise<AuthResult> {
    const result = await this._resolveLoginId(ctx);
    if (!result.ok) {
      throw new NotLoginException(result.reason ?? NotLoginType.NOT_TOKEN, result.token);
    }
    return { ok: result.ok, loginId: result.loginId, token: result.token };
  }

  /**
   * 登出
   */
  async logout(token: string): Promise<boolean | null> {
    if (!token) return null;

    const loginId = await this.tokenStore.deleteFullToken(token);
    if (!loginId) return null;

    const list = await this.getDeviceList(loginId);
    const info = list.find((d) => d.token === token);
    if (info) {
      await this.store.delete(this.keys.sessionKey(loginId, info.device));
      await this.sessions.removeFromSessionList(loginId, info.device);
    }

    if (this.tokenStore.isJwtMode()) {
      await this.sessions.writeOfflineRecord(token, "LOGOUT");
    } else {
      await this.sessions.cleanupSessionDataIfEmpty(loginId);
    }

    this.emitAuditEvent("token.logged_out", {
      loginId,
      reason: "LOGOUT",
      revokeSource: "token",
      tokenFingerprint: fingerprintToken(token),
    });
    return true;
  }

  /**
   * 根据登录 ID 全端登出
   */
  async logoutByLoginId(loginId: string): Promise<boolean | null> {
    if (!loginId) return null;

    const list = await this.getDeviceList(loginId);
    if (list.length === 0) return null;

    for (const { device, token } of list) {
      const removed = await this.tokenStore.deleteFullToken(token);
      if (!removed && this.tokenStore.isJwtMode()) {
        continue;
      }
      await this.store.delete(this.keys.sessionKey(loginId, device));
      this.emitAuditEvent("token.logged_out", {
        loginId,
        device,
        reason: "LOGOUT_BY_LOGIN_ID",
        tokenFingerprint: fingerprintToken(token),
      });
    }

    await this.store.delete(this.keys.sessionListKey(loginId));
    await this.sessions.removeFromOnlineIndex(loginId);
    await this.store.delete(this.keys.sessionDataKey(loginId));
    return true;
  }

  /**
   * 踢人下线
   */
  async kickout(loginId: string, device: string = "default"): Promise<boolean | null> {
    if (!loginId) return null;
    const sessionKey = this.keys.sessionKey(loginId, device);
    const sessionValue = await getStoreValue(this.store, sessionKey);
    if (!sessionValue) return null;

    const list = await this.getDeviceList(loginId);
    const fullToken = list.find((d) => d.device === device)?.token ?? sessionValue;

    await this.tokenStore.markSessionValueRevoked(sessionValue, NotLoginType.KICK_OUT);
    await this.store.delete(sessionKey);
    await this.sessions.removeFromSessionList(loginId, device);
    await this.sessions.cleanupSessionDataIfEmpty(loginId);
    await this.sessions.writeOfflineRecord(fullToken, NotLoginType.KICK_OUT);

    this.emitAuditEvent("token.kicked_out", {
      loginId,
      device,
      tokenFingerprint: fingerprintToken(fullToken),
    });
    return true;
  }

  async refreshToken(token: string, timeout?: DurationInput): Promise<RefreshResult> {
    return this.families.refreshToken(token, timeout);
  }

  async revoke(target: string, scope: RevokeScope): Promise<RevokeResult> {
    return this.families.revoke(target, scope);
  }

  /**
   * 按 kid 紧急撤销 JWT：写入独立撤销键空间，该 kid 签发的所有 Token 将在校验与刷新阶段被拒绝
   */
  async revokeJwtKid(kid: string, timeout?: DurationInput, reason?: string): Promise<void> {
    if (typeof kid !== "string" || !kid.trim()) {
      throw new Error("invalid kid");
    }
    const ttlSec =
      timeout !== undefined
        ? normalizeDuration(timeout, {
            field: "timeout",
            allowZero: true,
            allowNever: true,
          })
        : this.config.timeout;
    await setStoreValue(
      this.store,
      this.keys.jwtKidRevokedKey(kid),
      JSON.stringify({ revokedAt: Date.now(), ...(reason ? { reason } : {}) }),
      ttlSec,
    );
    this.emitAuditEvent("key.kid_revoked", {
      kid,
      action: "revoke",
      outcome: "success",
      revokeSource: "kid",
      reason: reason ?? "KID_REVOKED",
    });
  }

  /**
   * 恢复已撤销的 JWT kid，使其签发的有效 Token 可重新通过校验
   */
  async restoreJwtKid(kid: string, reason?: string): Promise<boolean> {
    if (typeof kid !== "string" || !kid.trim()) {
      throw new Error("invalid kid");
    }
    const key = this.keys.jwtKidRevokedKey(kid);
    const existing = await getStoreValue(this.store, key);
    if (existing === null) return false;
    await this.store.delete(key);
    this.emitAuditEvent("key.kid_restored", {
      kid,
      action: "restore",
      outcome: "success",
      reason: reason ?? "KID_RESTORED",
    });
    return true;
  }

  /**
   * 查询指定 JWT kid 是否处于撤销状态
   */
  async isJwtKidRevoked(kid: string): Promise<boolean> {
    if (!kid) return false;
    return this.tokenStore.isJwtKidRevoked(kid);
  }

  /**
   * 刷新 token 过期时间
   */
  async renewTimeout(token: string, timeout: DurationInput): Promise<boolean | null> {
    if (!token) return null;

    const timeoutSec = normalizeDuration(timeout, {
      field: "timeout",
      allowZero: true,
      allowNever: true,
    });
    return this.tokenStore.renewTimeout(token, timeoutSec, (loginId) =>
      this.getDeviceList(loginId),
    );
  }

  /**
   * 获取 session
   */
  getSession(loginId: string): XltSession {
    const key = this.keys.sessionDataKey(loginId);
    return new XltSession(loginId, this.store, key, this.config.timeout);
  }

  /**
   * 获取下线记录
   */
  async getOfflineRecords(token: string): Promise<{ reason: string; time: number } | null> {
    return this.sessions.getOfflineRecords(token);
  }

  /**
   * 查询某账号所有在线设备
   */
  async getDeviceList(loginId: string): Promise<DeviceInfo[]> {
    return this.sessions.getDeviceList(loginId);
  }

  /**
   * 分页查询某账号的在线会话（脱敏：不暴露原始 token，仅返回指纹）
   */
  async getSessionList(loginId: string, options: SessionQueryOptions = {}): Promise<SessionPage> {
    return this.sessions.getSessionList(loginId, options);
  }

  /**
   * 查询 token 对应的登录 ID（不校验活跃超时等附加状态）
   */
  async getLoginIdByToken(token: string): Promise<string | null> {
    return this.tokenStore.getLoginIdByToken(token);
  }

  /**
   * 登出指定设备（自愿登出，非强制踢下线）
   */
  async logoutByDevice(loginId: string, device: string): Promise<boolean | null> {
    const sessionValue = await getStoreValue(this.store, this.keys.sessionKey(loginId, device));
    if (!sessionValue) return null;

    const list = await this.getDeviceList(loginId);
    const fullToken = list.find((d) => d.device === device)?.token ?? sessionValue;

    await this.tokenStore.deleteSessionValue(sessionValue);
    await this.store.delete(this.keys.sessionKey(loginId, device));
    await this.sessions.removeFromSessionList(loginId, device);
    await this.sessions.writeOfflineRecord(fullToken, "LOGOUT");

    this.emitAuditEvent("token.logged_out", {
      loginId,
      device,
      reason: "LOGOUT_BY_DEVICE",
      tokenFingerprint: fingerprintToken(fullToken),
    });
    return true;
  }

  /**
   * 踢掉指定设备
   */
  async kickoutByDevice(loginId: string, device: string): Promise<boolean | null> {
    const sessionValue = await getStoreValue(this.store, this.keys.sessionKey(loginId, device));
    if (!sessionValue) return null;

    const list = await this.getDeviceList(loginId);
    const fullToken = list.find((d) => d.device === device)?.token ?? sessionValue;

    await this.tokenStore.markSessionValueRevoked(sessionValue, NotLoginType.KICK_OUT);
    await this.store.delete(this.keys.sessionKey(loginId, device));
    await this.sessions.removeFromSessionList(loginId, device);
    await this.sessions.writeOfflineRecord(fullToken, NotLoginType.KICK_OUT);

    this.emitAuditEvent("token.kicked_out", {
      loginId,
      device,
      tokenFingerprint: fingerprintToken(fullToken),
    });
    return true;
  }

  /**
   * 踢掉指定 token
   */
  async kickoutByToken(token: string): Promise<boolean | null> {
    const loginId = await this.tokenStore.getLoginIdByToken(token);
    if (!loginId) return null;

    await this.tokenStore.revokeFullToken(token, NotLoginType.KICK_OUT);
    const list = await this.getDeviceList(loginId);
    const info = list.find((d) => d.token === token);
    if (info) {
      await this.store.delete(this.keys.sessionKey(loginId, info.device));
      await this.sessions.removeFromSessionList(loginId, info.device);
    }
    await this.sessions.writeOfflineRecord(token, NotLoginType.KICK_OUT);

    this.emitAuditEvent("token.kicked_out", {
      loginId,
      revokeSource: "token",
      tokenFingerprint: fingerprintToken(token),
    });
    return true;
  }

  /**
   * 查询所有在线 loginIds
   */
  async getOnlineLoginIds(opts: { page?: number; pageSize?: number } = {}): Promise<string[]> {
    return this.sessions.getOnlineLoginIds(opts);
  }

  /**
   * 在线用户数
   */
  async getOnlineCount(): Promise<number> {
    return this.sessions.getOnlineCount();
  }

  /**
   * 强制某账号所有设备下线
   */
  async forceLogout(loginId: string): Promise<boolean> {
    const list = await this.getDeviceList(loginId);
    for (const { device } of list) {
      await this.kickoutByDevice(loginId, device);
    }
    return true;
  }

  /**
   * 批量踢下线：按设备列表踢掉某账号的多个设备
   */
  async kickoutByDevices(loginId: string, devices: string[]): Promise<number> {
    if (!loginId || devices.length === 0) return 0;
    let kicked = 0;
    for (const device of devices) {
      if (await this.kickoutByDevice(loginId, device)) kicked += 1;
    }
    return kicked;
  }

  /**
   * 批量登出：按设备列表登出某账号的多个设备
   */
  async logoutByDevices(loginId: string, devices: string[]): Promise<number> {
    if (!loginId || devices.length === 0) return 0;
    let loggedOut = 0;
    for (const device of devices) {
      if (await this.logoutByDevice(loginId, device)) loggedOut += 1;
    }
    return loggedOut;
  }

  /**
   * 批量踢下线：按用户列表踢掉多个账号的全部设备
   */
  async kickoutByLoginIds(loginIds: string[]): Promise<number> {
    let kicked = 0;
    for (const loginId of loginIds) {
      if ((await this.getDeviceList(loginId)).length === 0) continue;
      await this.forceLogout(loginId);
      kicked += 1;
    }
    return kicked;
  }

  /**
   * 批量登出：按用户列表登出多个账号的全部设备
   */
  async logoutByLoginIds(loginIds: string[]): Promise<number> {
    let loggedOut = 0;
    for (const loginId of loginIds) {
      if (await this.logoutByLoginId(loginId)) loggedOut += 1;
    }
    return loggedOut;
  }

  private async _resolveLoginId(ctx: HttpContext): Promise<AuthResult> {
    const token = await this.getTokenValue(ctx);
    if (!token) return { ok: false, reason: NotLoginType.NOT_TOKEN };

    const result = await this.tokenStore.resolveToken(token);
    if (result.ok) {
      ctx.state.stpLoginId = result.loginId;
      ctx.state.stpToken = result.token;
    }
    return result;
  }

  /** 审计事件使用完整 token 生成指纹（JWT 模式下 session 存的是 jti） */
  private async _resolveAuditToken(
    loginId: string,
    device: string,
    sessionValue: string,
  ): Promise<string> {
    if (!this.tokenStore.isJwtMode()) return sessionValue;
    const list = await this.getDeviceList(loginId);
    const info = list.find((d) => d.device === device);
    return info?.token ?? sessionValue;
  }

  private emitAuditEvent(
    type: XltAuditEventType,
    event: Omit<XltAuditEvent, "schemaVersion" | "type" | "occurredAt">,
  ): void {
    if (!this.eventSink?.emit) return;
    const payload: XltAuditEvent = {
      schemaVersion: 1,
      type,
      occurredAt: Date.now(),
      ...event,
    };
    try {
      const result = this.eventSink.emit(payload);
      if (result instanceof Promise) {
        result.catch((err) => console.error(`[xlt-token] event ${type} error:`, err));
      }
    } catch (err) {
      console.error(`[xlt-token] event ${type} error:`, err);
    }
  }
}

function fingerprintToken(token: string): string {
  return createHash("sha256").update(token).digest("hex").slice(0, 16);
}
