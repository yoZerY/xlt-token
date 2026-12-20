import type { DeviceInfo, DurationInput, XltTokenConfig } from "../config/xlt-token-config.js";
import type { XltTokenKeys } from "../config/xlt-token-keys.js";
import { persistentTtl, type XltTokenStore } from "../store/xlt-token-store.interface.js";
import {
  getStoreValue,
  runWithCasRetry,
  scanStoreKeys,
  setStoreValue,
  ttlFromSeconds,
} from "../store/store-helpers.js";
import { normalizeDuration } from "../time/duration.js";

export interface SessionQueryOptions {
  /** 按设备过滤，支持单个或列表 */
  device?: string | string[];
  /** 按 IP 精确过滤 */
  ip?: string;
  /** 仅返回登录时间晚于该时间戳（毫秒）的会话 */
  loginAfter?: number;
  /** 仅返回登录时间早于该时间戳（毫秒）的会话 */
  loginBefore?: number;
  /** 页码，从 0 开始 */
  page?: number;
  /** 每页条数，默认 20，最大 100 */
  pageSize?: number;
  /** 排序字段，默认 loginTime */
  sortBy?: "loginTime" | "device";
  /** 排序方向，默认 desc（最新登录在前） */
  sortOrder?: "asc" | "desc";
}

/** 脱敏后的会话信息：不暴露原始 token */
export interface SessionInfo {
  device: string;
  loginTime: number;
  ip?: string;
  tokenFingerprint: string;
}

export interface SessionPage {
  items: SessionInfo[];
  total: number;
  page: number;
  pageSize: number;
}

/**
 * 内部会话管理器：负责多端索引（有界 CAS 重试）、在线统计、脱敏分页检索与下线记录。
 */
export class SessionManager {
  constructor(
    private readonly config: XltTokenConfig,
    private readonly store: XltTokenStore,
    private readonly keys: XltTokenKeys,
    private readonly fingerprint: (token: string) => string,
  ) {}

  async addToSessionList(loginId: string, info: DeviceInfo, timeout: DurationInput): Promise<void> {
    const key = this.keys.sessionListKey(loginId);
    const ttl = normalizeDuration(timeout, { field: "timeout", allowZero: true, allowNever: true });
    let becameOnline = false;

    await runWithCasRetry(
      async () => {
        const raw = await getStoreValue(this.store, key);
        const list: DeviceInfo[] = raw ? JSON.parse(raw) : [];
        becameOnline = list.length === 0;
        const next = [...list.filter((entry) => entry.device !== info.device), info];
        const serialized = JSON.stringify(next);
        if (raw === null) {
          return this.store.setIfAbsent(key, serialized, ttlFromSeconds(ttl));
        }
        return this.store.compareAndSet(key, raw, serialized, ttlFromSeconds(ttl));
      },
      { operation: `addToSessionList(${loginId})` },
    );

    if (becameOnline && this.config.onlineIndexEnabled) {
      await this.addToOnlineIndex(loginId);
    }
  }

  async removeFromSessionList(loginId: string, device: string): Promise<void> {
    const key = this.keys.sessionListKey(loginId);
    let becameOffline = false;

    await runWithCasRetry(
      async () => {
        const raw = await getStoreValue(this.store, key);
        if (!raw) {
          becameOffline = false;
          return true;
        }
        const list: DeviceInfo[] = JSON.parse(raw);
        const filtered = list.filter((d) => d.device !== device);
        if (filtered.length === 0) {
          becameOffline = true;
          return this.store.compareAndDelete(key, raw);
        }
        becameOffline = false;
        return this.store.compareAndSet(key, raw, JSON.stringify(filtered), { kind: "keep" });
      },
      { operation: `removeFromSessionList(${loginId}, ${device})` },
    );

    if (becameOffline && this.config.onlineIndexEnabled) {
      await this.removeFromOnlineIndex(loginId);
    }
  }

  async addToOnlineIndex(loginId: string): Promise<void> {
    if (!this.config.onlineIndexEnabled) return;
    const key = this.keys.onlineIndexKey();

    await runWithCasRetry(
      async () => {
        const raw = await getStoreValue(this.store, key);
        const ids: string[] = raw ? JSON.parse(raw) : [];
        if (ids.includes(loginId)) return true;
        const serialized = JSON.stringify([...ids, loginId]);
        if (raw === null) {
          return this.store.setIfAbsent(key, serialized, persistentTtl());
        }
        return this.store.compareAndSet(key, raw, serialized, persistentTtl());
      },
      { operation: `addToOnlineIndex(${loginId})` },
    );
  }

  async removeFromOnlineIndex(loginId: string): Promise<void> {
    if (!this.config.onlineIndexEnabled) return;
    const key = this.keys.onlineIndexKey();

    await runWithCasRetry(
      async () => {
        const raw = await getStoreValue(this.store, key);
        if (raw === null) return true;
        const ids: string[] = JSON.parse(raw);
        if (!ids.includes(loginId)) return true;
        const next = ids.filter((id) => id !== loginId);
        if (next.length === 0) {
          return this.store.compareAndDelete(key, raw);
        }
        return this.store.compareAndSet(key, raw, JSON.stringify(next), persistentTtl());
      },
      { operation: `removeFromOnlineIndex(${loginId})` },
    );
  }

  async getDeviceList(loginId: string): Promise<DeviceInfo[]> {
    const raw = await getStoreValue(this.store, this.keys.sessionListKey(loginId));
    return raw ? JSON.parse(raw) : [];
  }

  async getSessionList(loginId: string, options: SessionQueryOptions = {}): Promise<SessionPage> {
    const {
      device,
      ip,
      loginAfter,
      loginBefore,
      page = 0,
      pageSize = 20,
      sortBy = "loginTime",
      sortOrder = "desc",
    } = options;

    const devices = device === undefined ? null : Array.isArray(device) ? device : [device];
    const size = Math.min(Math.max(pageSize, 1), 100);
    const start = Math.max(page, 0) * size;

    const list = await this.getDeviceList(loginId);
    const filtered = list.filter((info) => {
      if (devices && !devices.includes(info.device)) return false;
      if (ip !== undefined && info.ip !== ip) return false;
      if (loginAfter !== undefined && info.loginTime <= loginAfter) return false;
      if (loginBefore !== undefined && info.loginTime >= loginBefore) return false;
      return true;
    });

    filtered.sort((a, b) => {
      const aValue = sortBy === "device" ? a.device : a.loginTime;
      const bValue = sortBy === "device" ? b.device : b.loginTime;
      const cmp = aValue < bValue ? -1 : aValue > bValue ? 1 : 0;
      return sortOrder === "asc" ? cmp : -cmp;
    });

    const items = filtered.slice(start, start + size).map((info) => ({
      device: info.device,
      loginTime: info.loginTime,
      ...(info.ip !== undefined ? { ip: info.ip } : {}),
      tokenFingerprint: this.fingerprint(info.token),
    }));

    return { items, total: filtered.length, page: Math.max(page, 0), pageSize: size };
  }

  async getOnlineLoginIds(opts: { page?: number; pageSize?: number } = {}): Promise<string[]> {
    const { page = 0, pageSize = 100 } = opts;
    const start = Math.max(page, 0) * pageSize;

    if (this.config.onlineIndexEnabled) {
      const raw = await getStoreValue(this.store, this.keys.onlineIndexKey());
      const ids: string[] = raw ? JSON.parse(raw) : [];
      return ids.slice(start, start + pageSize);
    }

    const pattern = `${this.config.tokenName}:login:session-list:*`;
    const keys = await scanStoreKeys(this.store, pattern);
    const prefix = `${this.config.tokenName}:login:session-list:`;
    return keys.slice(start, start + pageSize).map((k) => k.slice(prefix.length));
  }

  async getOnlineCount(): Promise<number> {
    if (this.config.onlineIndexEnabled) {
      const raw = await getStoreValue(this.store, this.keys.onlineIndexKey());
      return raw ? (JSON.parse(raw) as string[]).length : 0;
    }

    const pattern = `${this.config.tokenName}:login:session-list:*`;
    const keys = await scanStoreKeys(this.store, pattern);
    return keys.length;
  }

  async writeOfflineRecord(token: string, reason: string): Promise<void> {
    if (!this.config.offlineRecordEnabled) return;

    const key = this.keys.offlineRecordKey(token);
    const record = JSON.stringify({ token, reason, time: Date.now() });
    try {
      await setStoreValue(this.store, key, record, this.config.offlineRecordTimeout ?? 3600);
    } catch (err) {
      console.error(`[xlt-token] writeOfflineRecord failed:`, err);
    }
  }

  async getOfflineRecords(token: string): Promise<{ reason: string; time: number } | null> {
    if (!token) return null;
    if (!this.config.offlineRecordEnabled) return null;

    const raw = await getStoreValue(this.store, this.keys.offlineRecordKey(token));
    return raw ? (JSON.parse(raw) as { reason: string; time: number }) : null;
  }

  async cleanupSessionDataIfEmpty(loginId: string): Promise<void> {
    if ((await this.getDeviceList(loginId)).length === 0) {
      await this.store.delete(this.keys.sessionDataKey(loginId));
    }
  }
}
