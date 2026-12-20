import type { DurationInput, XltTokenConfig } from "../config/xlt-token-config.js";

export interface TokenStrategy<T = any> {
  readonly kind?: "opaque" | "jwt";
  generateToken(payload: T): string;
  verifyToken(token: string): T;
  verifyTokenAsync?: (token: string) => Promise<T>;
  extractKid?: (token: string) => string | undefined;
  createToken(
    loginId: string,
    config: XltTokenConfig,
    options?: { timeout?: DurationInput },
  ): string;
}
