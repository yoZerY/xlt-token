export type XltAuditEventType =
  | "token.logged_in"
  | "token.refreshed"
  | "token.logged_out"
  | "token.kicked_out"
  | "token.replaced"
  | "token.family_revoked"
  | "key.jwks_refreshed"
  | "key.jwks_refresh_failed"
  | "key.jwks_key_removed"
  | "key.kid_revoked"
  | "key.kid_restored"
  | "key.used";

export type XltAuditOutcome = "success" | "failure" | "degraded";
export type XltRevokeSource = "token" | "family" | "kid";

export interface XltAuditEvent {
  schemaVersion: 1;
  type: XltAuditEventType;
  occurredAt: number;
  loginId?: string;
  device?: string;
  reason?: string;
  tokenFingerprint?: string;
  previousTokenFingerprint?: string;
  nextTokenFingerprint?: string;
  familyIdFingerprint?: string;
  kid?: string;
  algorithm?: string;
  action?: string;
  outcome?: XltAuditOutcome;
  revokeSource?: XltRevokeSource;
  keyCount?: number;
  addedKids?: string[];
  removedKids?: string[];
  source?: string;
}
