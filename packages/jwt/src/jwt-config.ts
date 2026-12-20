import type { Secret, SignOptions } from "jsonwebtoken";
import { KeyObject } from "node:crypto";
import type { XltEventSink } from "@xlt-token/core";
import type { JwtKeySource } from "./jwks-key-source.js";

export type JwtAlgorithm = Extract<
  SignOptions["algorithm"],
  "HS256" | "HS384" | "HS512" | "RS256" | "RS384" | "RS512" | "ES256" | "ES384" | "ES512"
>;

export interface JwtKeyInput {
  kid: string;
  algorithm: JwtAlgorithm;
  secret?: Secret;
  signingKey?: Secret;
  verificationKey?: Secret;
}

export interface JwtKey {
  kid: string;
  algorithm: JwtAlgorithm;
  signingKey: Secret;
  verificationKey: Secret;
}

export type JwtAudience = string | [string, ...string[]];

export interface JwtKeyUsageAuditConfig {
  /** 是否开启 key.used 密钥使用审计（默认 false，避免每请求事件风暴） */
  enabled?: boolean;
  /** 采样率 [0, 1]，默认 1（仅在 enabled 为 true 时生效） */
  sampleRate?: number;
}

export interface NormalizedJwtKeyUsageAuditConfig {
  enabled: boolean;
  sampleRate: number;
}

export interface JwtStrategyConfigInput {
  activeKid?: string;
  keys?: JwtKeyInput[];
  keySource?: JwtKeySource;
  issuer?: string;
  audience?: JwtAudience;
  eventSink?: XltEventSink;
  keyUsageAudit?: JwtKeyUsageAuditConfig;
}

export interface JwtStrategyConfig {
  activeKid?: string;
  activeKey?: JwtKey;
  keys: ReadonlyMap<string, JwtKey>;
  keySource?: JwtKeySource;
  issuer?: string;
  audience?: JwtAudience;
  eventSink?: XltEventSink;
  keyUsageAudit: NormalizedJwtKeyUsageAuditConfig;
}

const supportedAlgorithms = new Set<JwtAlgorithm>([
  "HS256",
  "HS384",
  "HS512",
  "RS256",
  "RS384",
  "RS512",
  "ES256",
  "ES384",
  "ES512",
]);

export function createJwtStrategyConfig(input: JwtStrategyConfigInput): JwtStrategyConfig {
  const keyInputs = input.keys ?? [];

  if (!input.keySource) {
    if (!input.activeKid) {
      throw new Error("JWT activeKid is required");
    }
    if (!keyInputs.length) {
      throw new Error("JWT keys must not be empty");
    }
  }

  const keys = new Map<string, JwtKey>();
  for (const keyInput of keyInputs) {
    const key = normalizeJwtKey(keyInput);
    if (keys.has(key.kid)) {
      throw new Error(`JWT key kid "${key.kid}" is duplicated`);
    }
    keys.set(key.kid, key);
  }

  let activeKey: JwtKey | undefined;
  if (keys.size > 0) {
    if (!input.activeKid) {
      throw new Error("JWT activeKid is required");
    }
    activeKey = keys.get(input.activeKid);
    if (!activeKey) {
      throw new Error(`JWT activeKid "${input.activeKid}" does not match any configured key`);
    }
  } else if (input.activeKid) {
    throw new Error(`JWT activeKid "${input.activeKid}" does not match any configured key`);
  }

  const keyUsageAudit = normalizeKeyUsageAudit(input.keyUsageAudit);

  return {
    activeKid: input.activeKid,
    activeKey,
    keys,
    keySource: input.keySource,
    issuer: input.issuer,
    audience: input.audience,
    eventSink: input.eventSink,
    keyUsageAudit,
  };
}

function normalizeKeyUsageAudit(input?: JwtKeyUsageAuditConfig): NormalizedJwtKeyUsageAuditConfig {
  const enabled = Boolean(input?.enabled);
  const sampleRate = input?.sampleRate ?? 1;
  if (
    typeof sampleRate !== "number" ||
    !Number.isFinite(sampleRate) ||
    sampleRate < 0 ||
    sampleRate > 1
  ) {
    throw new Error("JWT keyUsageAudit.sampleRate must be a number between 0 and 1");
  }
  return { enabled, sampleRate };
}

function normalizeJwtKey(input: JwtKeyInput): JwtKey {
  if (!input.kid) {
    throw new Error("JWT key kid is required");
  }
  if (!supportedAlgorithms.has(input.algorithm)) {
    throw new Error(`JWT algorithm "${input.algorithm}" is not supported`);
  }

  const signingKey = input.signingKey ?? input.secret;
  const verificationKey = input.verificationKey ?? input.secret ?? input.signingKey;
  if (!signingKey || !verificationKey) {
    throw new Error(`JWT key "${input.kid}" requires signing and verification keys`);
  }
  if (input.algorithm.startsWith("HS")) {
    assertStrongHmacSecret(input.kid, signingKey);
  }

  return {
    kid: input.kid,
    algorithm: input.algorithm,
    signingKey,
    verificationKey,
  };
}

function assertStrongHmacSecret(kid: string, secret: Secret): void {
  const length =
    typeof secret === "string"
      ? Buffer.byteLength(secret)
      : Buffer.isBuffer(secret)
        ? secret.byteLength
        : secret instanceof KeyObject && secret.type === "secret"
          ? (secret.symmetricKeySize ?? 0)
          : 0;

  if (length < 32) {
    throw new Error(`JWT key "${kid}" uses a weak HMAC secret; use at least 32 bytes`);
  }
}
