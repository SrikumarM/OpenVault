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
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { api, ApiError, setCsrf, setUnauthenticatedHandler } from "./api";
import { useAutoLock, type AutoLock } from "./autolock";
import { getWithPrf } from "./webauthn-prf";

interface State {
  status: "loading" | "anonymous" | "locked" | "unlocked";
  email?: string;
  account?: UnlockedAccount;
  vaults: OpenedVault[];
  /** The vault has its own passphrase (otherwise the account password unlocks it). Known once signed in. */
  separatePassphrase?: boolean;
}

interface Ctx extends State {
  autoLock: AutoLock;
  /** The vault the app is working in. Kept for this browser tab only. */
  activeVault: OpenedVault | null;
  setActiveVault(id: string): void;
  /** Signs in. With a separate vault passphrase the vault stays locked unless `passphrase` is given too. */
  login(email: string, password: string, totp?: string, passphrase?: string): Promise<void>;
  loginWithPasskey(email: string, password: string): Promise<void>;
  /** No password: the passkey proves who you are and, through PRF, also opens the vault. */
  signInWithPasskey(email: string): Promise<void>;
  /** Unlocks with the vault passphrase (or the account password, for accounts without a separate passphrase). */
  unlock(secret: string): Promise<void>;
  /** After a passphrase was set or changed in Settings. */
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
      .catch(() => setState({ status: "anonymous", vaults: [] }));
  }, []);

  const lock = useCallback(() => {
    setState((s) => (s.status === "unlocked" ? { status: "locked", email: s.email, vaults: [], separatePassphrase: s.separatePassphrase } : s));
  }, []);

  const autoLock = useAutoLock(state.status === "unlocked", lock);

  // The server ended the session (signed out elsewhere, idle too long): go back to the sign-in screen.
  useEffect(() => {
    setUnauthenticatedHandler(() => {
      setCsrf(null);
      setState((s) => (s.status === "anonymous" ? s : { status: "anonymous", vaults: [] }));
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

  const finishLogin = useCallback(
    async (email: string, password: string, authKey: string, extra: object, passphrase?: string) => {
      const res = await api<{ csrfToken: string; user: { email: string }; keys: LoginKeys }>("POST", "/auth/login", { email, authKey, ...extra });
      const separate = hasVaultPassphrase(res.keys);
      // Signed in. With its own passphrase the vault stays locked until that is entered (the Unlock step).
      if (separate && !passphrase) {
        setCsrf(res.csrfToken);
        setState({ status: "locked", email: res.user.email, vaults: [], separatePassphrase: true });
        return;
      }
      let account: UnlockedAccount;
      try {
        account = await unlockAccount(separate ? passphrase! : password, res.keys);
      } catch {
        throw new ApiError(0, "UNLOCK_FAILED", "Could not unlock the account");
      }
      await adopt(res.user.email, res.csrfToken, account, separate);
    },
    [adopt],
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

  const signInWithPasskey = useCallback(
    async (email: string) => {
      const { challengeId, options, prfSalts } = await api<{ challengeId: string; options: object; prfSalts: Record<string, string> }>("POST", "/auth/passkeys/login/options", { email });
      const { response, prf } = await getWithPrf(options, prfSalts);
      const res = await api<{ csrfToken: string; user: { email: string }; keys: LoginKeys; passkey: { credentialId: string; envelope: string } }>("POST", "/auth/passkeys/login", { challengeId, response });
      try {
        if (!prf) throw new Error("no PRF output");
        const accountKey = await unwrapAccountKeyFromPasskey(prf, res.passkey.envelope, res.passkey.credentialId);
        await adopt(res.user.email, res.csrfToken, await unlockWithAccountKey(accountKey, res.keys));
      } catch {
        await api("POST", "/auth/logout").catch(() => undefined); // a session without keys is useless
        throw new ApiError(0, "UNLOCK_FAILED", "This passkey could not unlock the vault");
      }
    },
    [adopt],
  );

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
    () => ({ ...state, autoLock, activeVault, setActiveVault, login, loginWithPasskey, signInWithPasskey, unlock, markSeparatePassphrase, adopt, lock, logout, reloadVaults }),
    [state, autoLock, activeVault, setActiveVault, login, loginWithPasskey, signInWithPasskey, unlock, markSeparatePassphrase, adopt, lock, logout, reloadVaults],
  );
  return <SessionCtx.Provider value={value}>{children}</SessionCtx.Provider>;
}

export { fromB64u };
