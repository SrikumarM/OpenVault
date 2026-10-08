import { riskOf } from "./permissions";

export type ScopeType = "organization" | "vault" | "folder" | "item" | "field";
export type Effect = "ALLOW" | "DENY";
export type Decision = "ALLOWED" | "DENIED" | "STEP_UP_REQUIRED";

export interface Scope {
  type: ScopeType;
  id: string;
}

export interface Grant {
  id?: string;
  permission: string;
  effect: Effect;
  scope: Scope;
  validFrom?: Date | null;
  expiresAt?: Date | null;
}

/** Instance/organization policies. They can only restrict; they never grant. */
export interface Policies {
  requireMfa?: boolean;
  /** Permissions that need a step-up within this many seconds. Defaults to none. */
  stepUpPermissions?: string[];
  stepUpWindowSeconds?: number;
  disablePlaintextExport?: boolean;
  disableExternalSharing?: boolean;
}

export interface Actor {
  mfaVerified?: boolean;
  stepUpAt?: Date | null;
}

export interface Request {
  permission: string;
  /** Most specific first, e.g. [field, item, folder (and ancestors), vault, organization]. */
  chain: Scope[];
  grants: Grant[];
  now?: Date;
  policies?: Policies;
  actor?: Actor;
  /** True when the action shares with someone outside the organization. */
  external?: boolean;
}

export interface Result {
  decision: Decision;
  reason: string;
  /** Which grants matched; no secret values are ever included. */
  trace: { matchedDeny: Grant[]; matchedAllow: Grant[]; policy?: string };
}

const sameScope = (a: Scope, b: Scope) => a.type === b.type && a.id === b.id;

function isActive(g: Grant, now: Date): boolean {
  if (g.validFrom && g.validFrom > now) return false;
  if (g.expiresAt && g.expiresAt <= now) return false;
  return true;
}

/**
 * Order: explicit DENY on any scope in the chain > explicit ALLOW (inherited downward) > default deny,
 * then policies. Permission says who may; cryptography separately says who can decrypt.
 */
export function evaluate(req: Request): Result {
  const now = req.now ?? new Date();
  const trace: Result["trace"] = { matchedDeny: [], matchedAllow: [] };

  if (riskOf(req.permission) === undefined) {
    return { decision: "DENIED", reason: "unknown permission", trace };
  }

  const relevant = req.grants.filter(
    (g) => g.permission === req.permission && isActive(g, now) && req.chain.some((s) => sameScope(s, g.scope)),
  );
  trace.matchedDeny = relevant.filter((g) => g.effect === "DENY");
  trace.matchedAllow = relevant.filter((g) => g.effect === "ALLOW");

  if (trace.matchedDeny.length > 0) return { decision: "DENIED", reason: "explicit deny", trace };
  if (trace.matchedAllow.length === 0) return { decision: "DENIED", reason: "no grant", trace };

  const p = req.policies ?? {};
  const a = req.actor ?? {};
  if (p.requireMfa && !a.mfaVerified) {
    return { decision: "DENIED", reason: "policy: MFA required", trace: { ...trace, policy: "requireMfa" } };
  }
  if (p.disablePlaintextExport && req.permission === "export.plaintext") {
    return { decision: "DENIED", reason: "policy: plaintext export disabled", trace: { ...trace, policy: "disablePlaintextExport" } };
  }
  if (p.disableExternalSharing && req.external) {
    return { decision: "DENIED", reason: "policy: external sharing disabled", trace: { ...trace, policy: "disableExternalSharing" } };
  }
  if (p.stepUpPermissions?.includes(req.permission)) {
    const windowMs = (p.stepUpWindowSeconds ?? 300) * 1000;
    const fresh = a.stepUpAt && now.getTime() - a.stepUpAt.getTime() <= windowMs;
    if (!fresh) {
      return { decision: "STEP_UP_REQUIRED", reason: "policy: recent authentication required", trace: { ...trace, policy: "stepUp" } };
    }
  }
  return { decision: "ALLOWED", reason: "allowed", trace };
}

export const can = (req: Request): boolean => evaluate(req).decision === "ALLOWED";
