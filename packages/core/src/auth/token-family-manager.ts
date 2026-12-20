import { randomUUID } from "node:crypto";
import type { DurationInput, XltTokenConfig } from "../config/xlt-token-config.js";
import type { XltTokenKeys } from "../config/xlt-token-keys.js";
import { NotLoginType } from "../const/index.js";
import type { XltAuditEvent, XltAuditEventType } from "../events/xlt-audit-event.js";
import {
  normalizeTokenLifecycleConfig,
  type NormalizedTokenLifecycleConfig,
} from "../lifecycle/token-lifecycle.js";
import type {
  RefreshResult,
  RevokeResult,
  RevokeScope,
  TokenFamilyState,
} from "../lifecycle/token-state.js";
import { finiteTtl, keepTtl, type XltTokenStore } from "../store/xlt-token-store.interface.js";
import { getStoreValue, runWithCasRetry, setStoreValue } from "../store/store-helpers.js";
import { normalizeDuration } from "../time/duration.js";
import type { TokenStrategy } from "../token/token-strategy.interface.js";
import type { SessionManager } from "./session-manager.js";
import type { TokenStoreAdapter } from "./token-store-adapter.js";

interface StoredTokenFamilyState extends TokenFamilyState {
  activeToken: string;
}

interface TokenFamilyLookup {
  familyId: string;
  generation: number;
}

type EmitAuditEvent = (
  type: XltAuditEventType,
  event: Omit<XltAuditEvent, "schemaVersion" | "type" | "occurredAt">,
) => void;

/**
 * 内部 Token Family 生命周期管理器：
 * - 使用独立随机 familyId 作为家族主键
 * - 维护 token -> (familyId, generation) 索引与各代际 token
 * - 支持原子轮转、旧 token / 并发重放检测以及全家族级联吊销
 */
export class TokenFamilyManager {
  constructor(
    private readonly config: XltTokenConfig,
    private readonly store: XltTokenStore,
    private readonly strategy: TokenStrategy,
    private readonly keys: XltTokenKeys,
    private readonly tokenStore: TokenStoreAdapter,
    private readonly sessions: SessionManager,
    private readonly emitAuditEvent: EmitAuditEvent,
    private readonly fingerprint: (token: string) => string,
  ) {}

  async ensureFamily(loginId: string, device: string, token: string): Promise<void> {
    const lifecycle = this.getLifecycleConfig();
    if (!lifecycle?.refresh.enabled) return;

    const existing = await this.readLookup(token);
    if (existing) {
      const raw = await getStoreValue(this.store, this.keys.tokenFamilyStateKey(existing.familyId));
      if (raw) return;
    }

    await this.createFamily(loginId, device, token);
  }

  async createFamily(loginId: string, device: string, token: string): Promise<void> {
    const lifecycle = this.getLifecycleConfig();
    if (!lifecycle?.refresh.enabled) return;

    const now = Date.now();
    const familyId = randomUUID();
    const state: StoredTokenFamilyState = {
      familyId,
      loginId,
      device,
      generation: 0,
      status: "active",
      accessExpiresAt: now + lifecycle.expiration.ttl * 1000,
      refreshExpiresAt: now + lifecycle.refresh.ttl * 1000,
      activeToken: token,
    };

    await setStoreValue(
      this.store,
      this.keys.tokenFamilyStateKey(familyId),
      JSON.stringify(state),
      lifecycle.refresh.ttl,
    );
    await setStoreValue(
      this.store,
      this.keys.tokenFamilyGenerationKey(familyId, 0),
      token,
      lifecycle.refresh.ttl,
    );
    await setStoreValue(
      this.store,
      this.keys.tokenFamilyLookupKey(token),
      JSON.stringify({ familyId, generation: 0 } satisfies TokenFamilyLookup),
      lifecycle.refresh.ttl,
    );
  }

  async refreshToken(token: string, timeout?: DurationInput): Promise<RefreshResult> {
    const lifecycle = this.getLifecycleConfig();
    if (!token || !lifecycle?.refresh.enabled) return { ok: false, code: "TOKEN_INVALID" };

    const lookup = await this.readLookup(token);
    if (!lookup) return { ok: false, code: "TOKEN_INVALID" };

    const { familyId, generation: tokenGeneration } = lookup;
    const stateKey = this.keys.tokenFamilyStateKey(familyId);
    const raw = await getStoreValue(this.store, stateKey);
    if (!raw) return { ok: false, code: "TOKEN_INVALID" };

    const state = JSON.parse(raw) as StoredTokenFamilyState;
    if (state.status === "revoked") return { ok: false, code: "TOKEN_REVOKED" };

    if (state.status !== "active" || tokenGeneration < state.generation) {
      if (lifecycle.refresh.replayDetection === "family") {
        await this.cascadeRevokeFamily(familyId, "REPLAY_DETECTED");
      }
      return { ok: false, code: "TOKEN_REPLAYED" };
    }

    const activeCheck = await this.tokenStore.checkTokenActiveForRefresh(token);
    if (!activeCheck.ok) return { ok: false, code: "TOKEN_INVALID" };

    if (state.refreshExpiresAt <= Date.now()) return { ok: false, code: "TOKEN_EXPIRED" };

    const resolvedTimeout = normalizeDuration(timeout ?? lifecycle.expiration.ttl, {
      field: "timeout",
      allowZero: true,
      allowNever: true,
    });
    const nextToken = this.strategy.createToken(state.loginId, this.config, {
      timeout: resolvedTimeout,
    });
    const now = Date.now();
    const nextState: StoredTokenFamilyState = {
      ...state,
      generation: state.generation + 1,
      activeToken: nextToken,
      accessExpiresAt: now + resolvedTimeout * 1000,
      refreshExpiresAt: now + lifecycle.refresh.ttl * 1000,
    };
    const nextRaw = JSON.stringify(nextState);

    const advanced = await this.store.compareAndSet(
      stateKey,
      raw,
      nextRaw,
      finiteTtl(lifecycle.refresh.ttl),
    );
    if (!advanced) {
      if (lifecycle.refresh.replayDetection === "family") {
        await this.cascadeRevokeFamily(familyId, "CONCURRENT_REPLAY");
      }
      return { ok: false, code: "TOKEN_REPLAYED" };
    }

    await setStoreValue(
      this.store,
      this.keys.tokenFamilyGenerationKey(familyId, nextState.generation),
      nextToken,
      lifecycle.refresh.ttl,
    );
    await setStoreValue(
      this.store,
      this.keys.tokenFamilyLookupKey(nextToken),
      JSON.stringify({ familyId, generation: nextState.generation } satisfies TokenFamilyLookup),
      lifecycle.refresh.ttl,
    );

    const previousIp = (await this.sessions.getDeviceList(state.loginId)).find(
      (entry) => entry.device === state.device,
    )?.ip;
    const blacklistTimeout =
      this.config.timeout === -1 || resolvedTimeout === -1
        ? -1
        : Math.max(this.config.timeout, lifecycle.expiration.ttl, resolvedTimeout);

    await this.tokenStore.persistToken(state.loginId, state.device, nextToken, resolvedTimeout);
    await this.tokenStore.revokeFullToken(token, NotLoginType.KICK_OUT, blacklistTimeout);
    await this.sessions.addToSessionList(
      state.loginId,
      {
        device: state.device,
        token: nextToken,
        loginTime: now,
        ...(previousIp !== undefined ? { ip: previousIp } : {}),
      },
      resolvedTimeout,
    );

    // 线性化兜底：若在持久化 nextToken 期间并发重放者已撤销该家族，立即补撤 nextToken，
    // 确保并发竞态下该家族的新一代 token 也无法继续使用
    const latestRaw = await getStoreValue(this.store, stateKey);
    if (latestRaw) {
      const latestState = JSON.parse(latestRaw) as StoredTokenFamilyState;
      if (latestState.status === "revoked") {
        await this.revokeActiveSessionAndTokens(latestState, [nextToken, token]);
      }
    }

    this.emitAuditEvent("token.refreshed", {
      loginId: state.loginId,
      device: state.device,
      previousTokenFingerprint: this.fingerprint(token),
      nextTokenFingerprint: this.fingerprint(nextToken),
      familyIdFingerprint: this.fingerprint(familyId),
    });
    return { ok: true, accessToken: nextToken, family: toPublicFamilyState(nextState) };
  }

  async revoke(target: string, scope: RevokeScope): Promise<RevokeResult> {
    if (scope !== "family") {
      throw new Error(`Unsupported revoke scope: ${scope}`);
    }

    const familyId = (await this.readLookup(target))?.familyId ?? target;
    const stateKey = this.keys.tokenFamilyStateKey(familyId);
    const raw = await getStoreValue(this.store, stateKey);
    if (!raw) return { ok: true, alreadyRevoked: true, scope };

    const state = JSON.parse(raw) as StoredTokenFamilyState;
    if (state.status === "revoked") {
      return { ok: true, alreadyRevoked: true, scope };
    }

    const transitioned = await this.cascadeRevokeFamily(familyId, "FAMILY_REVOKED");
    return { ok: true, alreadyRevoked: !transitioned, scope };
  }

  private async cascadeRevokeFamily(familyId: string, reason: string): Promise<boolean> {
    const stateKey = this.keys.tokenFamilyStateKey(familyId);
    let finalState: StoredTokenFamilyState | null = null;
    let transitioned = false;

    await runWithCasRetry(
      async () => {
        const raw = await getStoreValue(this.store, stateKey);
        if (!raw) return true;

        const state = JSON.parse(raw) as StoredTokenFamilyState;
        finalState = state;
        if (state.status === "revoked") return true;

        const revoked: StoredTokenFamilyState = { ...state, status: "revoked" };
        const changed = await this.store.compareAndSet(
          stateKey,
          raw,
          JSON.stringify(revoked),
          keepTtl(),
        );
        if (changed) {
          finalState = revoked;
          transitioned = true;
          return true;
        }
        return false;
      },
      { operation: `cascadeRevokeFamily(${this.fingerprint(familyId)})` },
    );

    if (!finalState) return false;

    const stateToRevoke: StoredTokenFamilyState = finalState;
    const tokens = await this.collectFamilyTokens(familyId, stateToRevoke);
    await this.revokeActiveSessionAndTokens(stateToRevoke, tokens);

    if (transitioned) {
      this.emitAuditEvent("token.family_revoked", {
        loginId: stateToRevoke.loginId,
        device: stateToRevoke.device,
        reason,
        revokeSource: "family",
        familyIdFingerprint: this.fingerprint(familyId),
        tokenFingerprint: this.fingerprint(stateToRevoke.activeToken),
      });
    }

    return transitioned;
  }

  private async collectFamilyTokens(
    familyId: string,
    state: StoredTokenFamilyState,
  ): Promise<string[]> {
    const tokens = new Set<string>();
    if (state.activeToken) tokens.add(state.activeToken);

    for (let gen = 0; gen <= state.generation; gen += 1) {
      const genToken = await getStoreValue(
        this.store,
        this.keys.tokenFamilyGenerationKey(familyId, gen),
      );
      if (genToken) tokens.add(genToken);
    }

    return [...tokens];
  }

  private async revokeActiveSessionAndTokens(
    state: StoredTokenFamilyState,
    tokens: string[],
  ): Promise<void> {
    for (const token of tokens) {
      await this.tokenStore.revokeFullToken(token, NotLoginType.KICK_OUT);
    }
    await this.store.delete(this.keys.sessionKey(state.loginId, state.device));
    await this.sessions.removeFromSessionList(state.loginId, state.device);
    await this.sessions.cleanupSessionDataIfEmpty(state.loginId);
  }

  private async readLookup(token: string): Promise<TokenFamilyLookup | null> {
    const raw = await getStoreValue(this.store, this.keys.tokenFamilyLookupKey(token));
    if (!raw) return null;
    try {
      return JSON.parse(raw) as TokenFamilyLookup;
    } catch {
      return null;
    }
  }

  private getLifecycleConfig(): NormalizedTokenLifecycleConfig | undefined {
    const lifecycle = this.config.lifecycle;
    if (!lifecycle) return undefined;
    if (typeof lifecycle.expiration.ttl === "number" && typeof lifecycle.refresh.ttl === "number") {
      return lifecycle as NormalizedTokenLifecycleConfig;
    }
    return normalizeTokenLifecycleConfig(lifecycle as any);
  }
}

function toPublicFamilyState(state: StoredTokenFamilyState): TokenFamilyState {
  return {
    familyId: state.familyId,
    loginId: state.loginId,
    device: state.device,
    generation: state.generation,
    status: state.status,
    accessExpiresAt: state.accessExpiresAt,
    refreshExpiresAt: state.refreshExpiresAt,
  };
}
