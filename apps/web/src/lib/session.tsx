"use client";

import {
  deriveLoginAuthKey,
  hasVaultPassphrase,
  fromB64u,
  openVault,
  unlockAccount,
  unlockWithAccountKey,
  unwrapAccountKeyFromPasskey,
  type LoginKeys,
  type OpenedVault,
  type UnlockedAccount,
} from "@pm/crypto";
import { startAuthentication } from "@simplewebauthn/browser";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api, ApiError, setCsrf, setUnauthenticatedHandler } from "./api";
import { useAutoLock, type AutoLock, type LockReason } from "./autolock";
import { evaluate, getWithPrf } from "./webauthn-prf";

interface State {
  status: "loading" | "anonymous" | "locked" | "unlocked";
  email?: string;
  account?: UnlockedAccount;
  vaults: OpenedVault[];
  /** The vault has its own passphrase (otherwise the account password unlocks it). Known once signed in. */
  separatePassphrase?: boolean;
  /** Signed out by the server: why, when it said (see `endedMessage`). */
  ended?: string | null;
  /** Locked: why (idle, hidden, or you asked). */
  locked?: LockReason;
  /** Just signed in with a second factor: may this browser be trusted, and for how many days (asked once). */
  trustOffer?: { days: number } | null;
}

type SignInReply = { csrfToken: string; user: { email: string }; keys: LoginKeys; trustOffer?: { days: number } };
type PasskeyReply = SignInReply & { passkey: { credentialId: string; envelope: string; salt: string } };

/**
 * What to tell someone whose session ended without their asking, on the sign-in screen. Nothing when they signed out
 * themselves or the server gave no reason.
 */
export function endedMessage(reason: string | null | undefined): string | null {
  switch (reason) {
    case "admin":
      return "An administrator signed you out. Sign in again to continue.";
    case "suspended":
      return "Your account was suspended. Ask an administrator.";
    case "idle":
      return "You were signed out after a period without activity.";
    case "expired":
      return "Your session reached its 12-hour limit. Sign in again to continue.";
    case "password_changed":
      return "Your password was changed, so your other sessions were signed out.";
    case "recovered":
      return "Your account was recovered, so every session was signed out.";
    case "ended_by_you":
      return "This session was ended from another of your devices.";
    default:
      return null;
  }
}

interface Ctx extends State {
  autoLock: AutoLock;
  /** The vault the app is working in. Kept for this browser tab only. */
  activeVault: OpenedVault | null;
  setActiveVault(id: string): void;
  /**
   * Signs in. With a separate vault passphrase the vault stays locked unless `passphrase` is given too. Throws
   * `MFA_ENROLLMENT_REQUIRED` (details: ticket, secret, otpauthUri) when two-step verification must be set up first.
   */
  login(email: string, password: string, totp?: string, passphrase?: string): Promise<void>;
  /** Finishes a sign-in that needed two-step set-up: the first code from the app. Returns the backup codes. */
  completeEnrollment(ticket: string, code: string, password: string, passphrase?: string): Promise<string[]>;
  loginWithPasskey(email: string, password: string): Promise<void>;
  /**
   * No password: the passkey proves who you are and, through PRF, also opens the vault (unless the account has a
   * separate vault passphrase: then only that opens it). Throws `PASSKEY_MFA_REQUIRED` when a code is needed too.
   * No email is sent: the device offers its own passkeys, and the server's first answer is the same for everyone.
   */
  signInWithPasskey(email?: string): Promise<void>;
  /** The code for a passkey sign-in that asked for one. */
  completePasskeyMfa(code: string): Promise<void>;
  /** Yes or no to "trust this browser". */
  answerTrustOffer(trust: boolean): Promise<void>;
  /** Unlocks with the vault passphrase (or the account password, for accounts without a separate passphrase). */
  unlock(secret: string): Promise<void>;
  /** After a passphrase was set or changed in Your account. */
  markSeparatePassphrase(): void;
  adopt(email: string, csrf: string, account: UnlockedAccount, separatePassphrase?: boolean): Promise<void>;
  lock(): void;
  reloadVaults(): Promise<void>;
  logout(): Promise<void>;
}

const SessionCtx = createContext<Ctx | null>(null);
export const useSession = (): Ctx => {
  const c = useContext(SessionCtx);
  if (!c) throw new Error("SessionProvider missing");
  return c;
};

interface ServerVault {
  id: string;
  metaCt: string;
  templateId?: string | null;
  owner?: boolean;
  ownerEmail?: string | null;
  members?: number;
  envelopes: { keyVersion: number; envelope: string }[];
}

async function loadVaults(account: UnlockedAccount): Promise<OpenedVault[]> {
  const { vaults } = await api<{ vaults: ServerVault[] }>("GET", "/vaults");
  return Promise.all(vaults.map((v) => openVault(account.privateKey, account.publicKey, v)));
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<State>({ status: "loading", vaults: [] });
  const [activeId, setActiveId] = useState<string | null>(null);
  useEffect(() => {
    try {
      setActiveId(window.sessionStorage.getItem("pm.vault"));
    } catch {
      /* no storage: the first vault is used */
    }
  }, []);
  const setActiveVault = useCallback((id: string) => {
    setActiveId(id);
    try {
      window.sessionStorage.setItem("pm.vault", id);
    } catch {
      /* ignore */
    }
  }, []);
  // Your own vault unless you opened one that was shared with you.
  const activeVault = state.vaults.find((v) => v.id === activeId) ?? state.vaults.find((v) => v.owner !== false) ?? state.vaults[0] ?? null;

  // Existing cookie session after a reload: keys are gone, so ask for the password again.
  useEffect(() => {
    api<{ user: { email: string }; csrfToken: string }>("GET", "/auth/me")
      .then(async (r) => {
        setCsrf(r.csrfToken);
        const keys = await api<LoginKeys>("GET", "/auth/keys").catch(() => null);
        setState({ status: "locked", email: r.user.email, vaults: [], separatePassphrase: keys ? hasVaultPassphrase(keys) : undefined });
      })
      // The handler below may already have said why the old session ended; keep that.
      .catch(() => setState((s) => (s.status === "anonymous" ? s : { status: "anonymous", vaults: [] })));
  }, []);

  const lockFor = useCallback((locked: LockReason) => {
    setState((s) => (s.status === "unlocked" ? { status: "locked", email: s.email, vaults: [], separatePassphrase: s.separatePassphrase, locked } : s));
  }, []);
  const lock = useCallback(() => lockFor({ why: "manual" }), [lockFor]);

  const autoLock = useAutoLock(state.status === "unlocked", lockFor);

  // The server ended the session (an administrator signed you out, idle too long…): back to the sign-in screen, which
  // says why.
  useEffect(() => {
    setUnauthenticatedHandler((reason) => {
      setCsrf(null);
      setState((s) => (s.status === "anonymous" && (s.ended ?? null) === reason ? s : { status: "anonymous", vaults: [], ended: reason }));
    });
    return () => setUnauthenticatedHandler(null);
  }, []);

  const adopt = useCallback(async (email: string, csrf: string, account: UnlockedAccount, separatePassphrase?: boolean) => {
    setCsrf(csrf);
    const vaults = await loadVaults(account);
    setState((s) => ({ status: "unlocked", email, account, vaults, separatePassphrase: separatePassphrase ?? s.separatePassphrase }));
  }, []);

  const prepare = useCallback(async (email: string, password: string) => {
    const pre = await api<{ kdfSalt: string; kdfParams: LoginKeys["kdfParams"] }>("POST", "/auth/prelogin", { email });
    return deriveLoginAuthKey(password, pre.kdfSalt, pre.kdfParams);
  }, []);

  /** After the server accepted the sign-in: open the vault with the password, or wait for the passphrase. */
  const afterSignIn = useCallback(
    async (res: SignInReply, password: string, passphrase?: string) => {
      const separate = hasVaultPassphrase(res.keys);
      const trustOffer = res.trustOffer ?? null;
      // Signed in. With its own passphrase the vault stays locked until that is entered (the Unlock step).
      if (separate && !passphrase) {
        setCsrf(res.csrfToken);
        setState({ status: "locked", email: res.user.email, vaults: [], separatePassphrase: true, trustOffer });
        return;
      }
      let account: UnlockedAccount;
      try {
        account = await unlockAccount(separate ? passphrase! : password, res.keys);
      } catch {
        throw new ApiError(0, "UNLOCK_FAILED", "Could not unlock the account");
      }
      await adopt(res.user.email, res.csrfToken, account, separate);
      setState((s) => ({ ...s, trustOffer }));
    },
    [adopt],
  );

  const finishLogin = useCallback(
    async (email: string, password: string, authKey: string, extra: object, passphrase?: string) =>
      afterSignIn(await api<SignInReply>("POST", "/auth/login", { email, authKey, ...extra }), password, passphrase),
    [afterSignIn],
  );

  const completeEnrollment = useCallback(
    async (ticket: string, code: string, password: string, passphrase?: string) => {
      const res = await api<{ csrfToken: string; user: { email: string }; keys: LoginKeys; backupCodes: string[] }>("POST", "/auth/mfa/enroll", { ticket, code });
      await afterSignIn(res, password, passphrase);
      return res.backupCodes;
    },
    [afterSignIn],
  );

  const login = useCallback(
    async (email: string, password: string, totp?: string, passphrase?: string) => finishLogin(email, password, await prepare(email, password), totp ? { totp } : {}, passphrase),
    [finishLogin, prepare],
  );

  /** Password first (it proves who is asking), then the passkey on this device answers the server's challenge. */
  const loginWithPasskey = useCallback(
    async (email: string, password: string) => {
      const authKey = await prepare(email, password);
      const optionsJSON = await api<Parameters<typeof startAuthentication>[0]["optionsJSON"]>("POST", "/auth/passkeys/options", { email, authKey });
      const passkey = await startAuthentication({ optionsJSON });
      await finishLogin(email, password, authKey, { passkey });
    },
    [finishLogin, prepare],
  );

  /**
   * After the server accepted a passkey sign-in. A passkey registered with "Also sign in and unlock my vault" carries
   * the Account Key, wrapped under its PRF output, and opens the vault: that box was the person's choice, with or
   * without a separate vault passphrase (ADR-015, replacing ADR-014's "the passphrase always opens it"). If this
   * passkey cannot open it (no PRF output from this device), an account with a passphrase waits at "Vault locked".
   */
  const afterPasskey = useCallback(
    async (res: PasskeyReply, prf: Uint8Array | null, salt: string) => {
      const trustOffer = res.trustOffer ?? null;
      const separate = hasVaultPassphrase(res.keys);
      try {
        // a passkey registered before the shared sign-in salt has its own: ask that one credential again (a second prompt)
        const output = prf && res.passkey.salt && res.passkey.salt !== salt ? await evaluate(res.passkey.credentialId, fromB64u(res.passkey.salt)) : prf;
        if (!output || !res.passkey.envelope) throw new Error("no PRF output");
        const accountKey = await unwrapAccountKeyFromPasskey(output, res.passkey.envelope, res.passkey.credentialId);
        await adopt(res.user.email, res.csrfToken, await unlockWithAccountKey(accountKey, res.keys), separate);
        setState((s) => ({ ...s, trustOffer }));
      } catch {
        if (separate) {
          setCsrf(res.csrfToken);
          setState({ status: "locked", email: res.user.email, vaults: [], separatePassphrase: true, trustOffer });
          return;
        }
        await api("POST", "/auth/logout").catch(() => undefined); // a session without keys is useless
        throw new ApiError(0, "UNLOCK_FAILED", "This passkey could not unlock the vault");
      }
    },
    [adopt],
  );

  // A passkey sign-in waiting for a code: the server's ticket and the passkey's PRF output and input (kept in memory only).
  const pendingPasskey = useRef<{ ticket: string; prf: Uint8Array | null; salt: string } | null>(null);

  const signInWithPasskey = useCallback(
    async () => {
      const { challengeId, options, prfSalt } = await api<{ challengeId: string; options: object; prfSalt: string }>("POST", "/auth/passkeys/login/options", {});
      const { response, prf } = await getWithPrf(options, prfSalt);
      let res: PasskeyReply;
      try {
        res = await api<PasskeyReply>("POST", "/auth/passkeys/login", { challengeId, response });
      } catch (e) {
        const ticket = e instanceof ApiError && e.code === "MFA_REQUIRED" ? (e.details as { ticket?: string } | undefined)?.ticket : undefined;
        if (ticket) {
          pendingPasskey.current = { ticket, prf, salt: prfSalt };
          throw new ApiError(401, "PASSKEY_MFA_REQUIRED", "Enter the code from your authenticator app");
        }
        throw e;
      }
      await afterPasskey(res, prf, prfSalt);
    },
    [afterPasskey],
  );

  const completePasskeyMfa = useCallback(
    async (code: string) => {
      const pending = pendingPasskey.current;
      if (!pending) throw new ApiError(0, "TICKET_EXPIRED", "Sign in with your passkey again");
      const res = await api<PasskeyReply>("POST", "/auth/passkeys/login/mfa", { ticket: pending.ticket, totp: code });
      pendingPasskey.current = null;
      await afterPasskey(res, pending.prf, pending.salt);
    },
    [afterPasskey],
  );

  const answerTrustOffer = useCallback(async (trust: boolean) => {
    setState((s) => ({ ...s, trustOffer: null }));
    if (trust) await api("POST", "/auth/trust-browser");
  }, []);

  const unlock = useCallback(
    async (secret: string) => {
      const keys = await api<LoginKeys>("GET", "/auth/keys");
      let account: UnlockedAccount;
      try {
        account = await unlockAccount(secret, keys);
      } catch {
        throw new ApiError(0, "WRONG_PASSWORD", hasVaultPassphrase(keys) ? "Wrong vault passphrase" : "Wrong account password");
      }
      const vaults = await loadVaults(account);
      setState((s) => ({ ...s, status: "unlocked", account, vaults, separatePassphrase: hasVaultPassphrase(keys) }));
    },
    [],
  );
  const markSeparatePassphrase = useCallback(() => setState((s) => ({ ...s, separatePassphrase: true })), []);

  const reloadVaults = useCallback(async () => {
    if (!state.account) return;
    const vaults = await loadVaults(state.account);
    setState((s) => ({ ...s, vaults }));
  }, [state.account]);

  const logout = useCallback(async () => {
    await api("POST", "/auth/logout").catch(() => undefined);
    setCsrf(null);
    setState({ status: "anonymous", vaults: [] });
  }, []);

  const value = useMemo(
    () => ({ ...state, autoLock, activeVault, setActiveVault, login, completeEnrollment, loginWithPasskey, signInWithPasskey, completePasskeyMfa, answerTrustOffer, unlock, markSeparatePassphrase, adopt, lock, logout, reloadVaults }),
    [state, autoLock, activeVault, setActiveVault, login, completeEnrollment, loginWithPasskey, signInWithPasskey, completePasskeyMfa, answerTrustOffer, unlock, markSeparatePassphrase, adopt, lock, logout, reloadVaults],
  );
  return <SessionCtx.Provider value={value}>{children}</SessionCtx.Provider>;
}

export { fromB64u };
