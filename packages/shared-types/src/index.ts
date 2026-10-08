export const RISK_LEVELS = ["L", "M", "H", "C"] as const;
export type RiskLevel = (typeof RISK_LEVELS)[number];

export const REGISTRATION_METHODS = ["admin_created", "invite", "open", "disabled"] as const;
export type RegistrationMethod = (typeof REGISTRATION_METHODS)[number];

export type Decision = "ALLOWED" | "DENIED" | "STEP_UP_REQUIRED";

/** Versioned encrypted payload header; see docs/CRYPTOGRAPHY.md §3. */
export interface EncryptedPayload {
  v: 1;
  alg: "A256GCM";
  kid: string;
  nonce: string;
  ct: string;
}

export function isRegistrationMethod(value: unknown): value is RegistrationMethod {
  return typeof value === "string" && (REGISTRATION_METHODS as readonly string[]).includes(value);
}
