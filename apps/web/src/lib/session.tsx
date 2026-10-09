"use client";

import {
  deriveLoginAuthKey,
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
}

interface Ctx extends State {
  autoLock: AutoLock;
  /** The vault the app is working in. Kept for this browser tab only. */
  activeVault: OpenedVault | null;
  setActiveVault(id: string): void;
  login(email: string, password: string, totp?: string): Promise<void>;
  loginWithPasskey(email: string, password: string): Promise<void>;
  /** No password: the passkey proves who you are and, through PRF, also opens the vault. */
  signInWithPasskey(email: string): Promise<void>;
  unlock(password: string): Promise<void>;
  adopt(email: string, csrf: string, account: UnlockedAccount): Promise<void>;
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
  const activeVault = state.vaults.find((v) => v.id === activeId) ?? state.vaults[0] ?? null;

  // Existing cookie session after a reload: keys are gone, so ask for the password again.
  useEffect(() => {
    api<{ user: { email: string }; csrfToken: string }>("GET", "/auth/me")
      .then((r) => {
        setCsrf(r.csrfToken);
        setState({ status: "locked", email: r.user.email, vaults: [] });
      })
      .catch(() => setState({ status: "anonymous", vaults: [] }));
  }, []);

  const lock = useCallback(() => {
    setState((s) => (s.status === "unlocked" ? { status: "locked", email: s.email, vaults: [] } : s));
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

  const adopt = useCallback(async (email: string, csrf: string, account: UnlockedAccount) => {
    setCsrf(csrf);
    setState({ status: "unlocked", email, account, vaults: await loadVaults(account) });
  }, []);

  const prepare = useCallback(async (email: string, password: string) => {
    const pre = await api<{ kdfSalt: string; kdfParams: LoginKeys["kdfParams"] }>("POST", "/auth/prelogin", { email });
    return deriveLoginAuthKey(password, pre.kdfSalt, pre.kdfParams);
  }, []);

  const finishLogin = useCallback(
    async (email: string, password: string, authKey: string, extra: object) => {
      const res = await api<{ csrfToken: string; user: { email: string }; keys: LoginKeys }>("POST", "/auth/login", { email, authKey, ...extra });
      let account: UnlockedAccount;
      try {
        account = await unlockAccount(password, res.keys);
      } catch {
        throw new ApiError(0, "UNLOCK_FAILED", "Could not unlock the account");
      }
      await adopt(res.user.email, res.csrfToken, account);
    },
    [adopt],
  );

  const login = useCallback(
    async (email: string, password: string, totp?: string) => finishLogin(email, password, await prepare(email, password), totp ? { totp } : {}),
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
    async (password: string) => {
      const keys = await api<LoginKeys>("GET", "/auth/keys");
      let account: UnlockedAccount;
      try {
        account = await unlockAccount(password, keys);
      } catch {
        throw new ApiError(0, "WRONG_PASSWORD", "Wrong master password");
      }
      const vaults = await loadVaults(account);
      setState((s) => ({ ...s, status: "unlocked", account, vaults }));
    },
    [],
  );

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

  const value = useMemo(() => ({ ...state, autoLock, activeVault, setActiveVault, login, loginWithPasskey, signInWithPasskey, unlock, adopt, lock, logout, reloadVaults }), [state, autoLock, activeVault, setActiveVault, login, loginWithPasskey, signInWithPasskey, unlock, adopt, lock, logout, reloadVaults]);
  return <SessionCtx.Provider value={value}>{children}</SessionCtx.Provider>;
}

export { fromB64u };
