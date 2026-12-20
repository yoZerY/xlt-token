import { randomUUID } from "node:crypto";
import jwt from "jsonwebtoken";
import type { JwtPayload, SignOptions } from "jsonwebtoken";
import type { DurationInput, TokenStrategy, XltAuditEvent, XltTokenConfig } from "@xlt-token/core";
import type { JwtVerificationKey } from "./jwks-key-source.js";
import type { JwtKey, JwtStrategyConfig } from "./jwt-config.js";

const { decode, sign, verify } = jwt;

export type XltJwtPayload = JwtPayload & { sub: string; jti: string };

export class JwtStrategy implements TokenStrategy<XltJwtPayload> {
  readonly kind = "jwt" as const;

  constructor(private readonly jwtConfig: JwtStrategyConfig) {}

  createToken(
    loginId: string,
    config: XltTokenConfig,
    options?: { timeout?: DurationInput },
  ): string {
    const jti = randomUUID();
    const expiresIn = resolveExpiresIn(options?.timeout ?? config.timeout);

    return this.signPayload(
      {
        sub: loginId,
        jti,
      },
      expiresIn,
    );
  }

  generateToken(payload: XltJwtPayload): string {
    return this.signPayload(payload);
  }

  extractKid(token: string): string | undefined {
    const decoded = decode(token, { complete: true });
    if (!decoded || typeof decoded === "string") {
      return undefined;
    }
    return typeof decoded.header.kid === "string" && decoded.header.kid.length > 0
      ? decoded.header.kid
      : undefined;
  }

  verifyToken(token: string): XltJwtPayload {
    const { kid, alg } = decodeHeader(token);

    // 静态 keys 优先于 keySource
    const key: JwtVerificationKey | undefined =
      this.jwtConfig.keys.get(kid) ?? this.jwtConfig.keySource?.getVerificationKeySync?.(kid);

    if (!key) {
      this.emitKeyUsageAudit({ kid, algorithm: alg, action: "verify", outcome: "failure" });
      throw new Error(`JWT key "${kid}" is not configured`);
    }

    return this.verifyWithKey(token, key, alg);
  }

  async verifyTokenAsync(token: string): Promise<XltJwtPayload> {
    const { kid, alg } = decodeHeader(token);

    // 静态 keys 优先于 keySource
    let key: JwtVerificationKey | undefined = this.jwtConfig.keys.get(kid);
    if (!key && this.jwtConfig.keySource) {
      key = await this.jwtConfig.keySource.getVerificationKey(kid);
    }

    if (!key) {
      this.emitKeyUsageAudit({ kid, algorithm: alg, action: "verify", outcome: "failure" });
      throw new Error(`JWT key "${kid}" is not configured`);
    }

    return this.verifyWithKey(token, key, alg);
  }

  private verifyWithKey(
    token: string,
    key: JwtVerificationKey,
    headerAlg: string | undefined,
  ): XltJwtPayload {
    if (headerAlg !== key.algorithm) {
      this.emitKeyUsageAudit({
        kid: key.kid,
        algorithm: key.algorithm,
        action: "verify",
        outcome: "failure",
      });
      throw new Error(
        `JWT algorithm "${String(headerAlg)}" does not match configured key algorithm`,
      );
    }

    let payload: string | JwtPayload;
    try {
      payload = verify(token, key.verificationKey, {
        algorithms: [key.algorithm],
        ...(this.jwtConfig.issuer && { issuer: this.jwtConfig.issuer }),
        ...(this.jwtConfig.audience && { audience: this.jwtConfig.audience }),
      });
    } catch (err) {
      this.emitKeyUsageAudit({
        kid: key.kid,
        algorithm: key.algorithm,
        action: "verify",
        outcome: "failure",
      });
      throw err;
    }

    if (typeof payload === "string") {
      this.emitKeyUsageAudit({
        kid: key.kid,
        algorithm: key.algorithm,
        action: "verify",
        outcome: "failure",
      });
      throw new Error("JWT payload must be an object");
    }
    if (typeof payload.sub !== "string" || typeof payload.jti !== "string") {
      this.emitKeyUsageAudit({
        kid: key.kid,
        algorithm: key.algorithm,
        action: "verify",
        outcome: "failure",
      });
      throw new Error("JWT payload requires string sub and jti claims");
    }

    this.emitKeyUsageAudit({
      kid: key.kid,
      algorithm: key.algorithm,
      action: "verify",
      outcome: "success",
    });

    return payload as XltJwtPayload;
  }

  private signPayload(payload: object, expiresIn?: DurationInput): string {
    const key = this.jwtConfig.activeKey;
    if (!key) {
      throw new Error("JWT signing requires activeKey to be configured");
    }
    const options: SignOptions = {
      algorithm: key.algorithm,
      keyid: key.kid,
      ...(this.jwtConfig.issuer && { issuer: this.jwtConfig.issuer }),
      ...(this.jwtConfig.audience && { audience: this.jwtConfig.audience }),
      ...(expiresIn !== undefined && { expiresIn }),
    };

    const signed = sign(payload, signingKeyFor(key), options);
    this.emitKeyUsageAudit({
      kid: key.kid,
      algorithm: key.algorithm,
      action: "sign",
      outcome: "success",
    });
    return signed;
  }

  private emitKeyUsageAudit(params: {
    kid: string;
    algorithm?: string;
    action: "sign" | "verify";
    outcome: "success" | "failure";
  }): void {
    const auditConfig = this.jwtConfig.keyUsageAudit;
    if (!auditConfig.enabled || !this.jwtConfig.eventSink?.emit) {
      return;
    }
    if (auditConfig.sampleRate <= 0) {
      return;
    }
    if (auditConfig.sampleRate < 1 && Math.random() >= auditConfig.sampleRate) {
      return;
    }

    const event: XltAuditEvent = {
      schemaVersion: 1,
      type: "key.used",
      occurredAt: Date.now(),
      kid: params.kid,
      ...(params.algorithm ? { algorithm: params.algorithm } : {}),
      action: params.action,
      outcome: params.outcome,
    };

    try {
      const result = this.jwtConfig.eventSink.emit(event);
      if (result instanceof Promise) {
        result.catch((err) => console.error("[xlt-token] event key.used error:", err));
      }
    } catch (err) {
      console.error("[xlt-token] event key.used error:", err);
    }
  }
}

function decodeHeader(token: string): { kid: string; alg?: string } {
  const decoded = decode(token, { complete: true });
  if (!decoded || typeof decoded === "string") {
    throw new Error("JWT token is malformed");
  }

  const { kid, alg } = decoded.header;
  if (!kid) {
    throw new Error("JWT token header is missing kid");
  }

  return {
    kid,
    alg: typeof alg === "string" ? alg : undefined,
  };
}

function resolveExpiresIn(timeout: DurationInput): DurationInput | undefined {
  if (timeout === -1) {
    return undefined;
  }
  return timeout;
}

function signingKeyFor(key: JwtKey) {
  return key.signingKey;
}
