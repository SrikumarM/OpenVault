"use client";

import { fingerprint, publicKeyFromPrivate } from "@pm/crypto";
import { Fingerprint } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useDialogs } from "@/components/dialogs";
import { Card, Notice } from "@/components/ui";
import { loadPins, pinKeys } from "@/lib/key-pins";
import type { KeyCheck, VerifyKeys } from "@/lib/scope-share";
import { useSession } from "@/lib/session";

/** Under a found colleague's fingerprint: whether it is the one you checked before, or a different one. */
export function KeyStatus({ changed, known }: { changed: boolean; known: boolean }) {
  if (changed)
    return (
      <p role="alert" className="rounded-lg bg-danger-soft px-3 py-2 text-sm font-medium text-danger">
        This is not the key you checked with them before. Do not share until they confirm the fingerprint above themselves.
      </p>
    );
  return known ? <p className="text-xs text-muted">You checked this fingerprint with them before.</p> : null;
}

/**
 * What a key replacement needs from this page: your own public key (from your private key), your pins, and a dialog
 * for the people whose keys you have not checked. Confirming pins the fingerprints shown. Null until unlocked.
 */
export function useKeyCheck(): (() => Promise<KeyCheck>) | null {
  const { account, email } = useSession();
  const { confirm } = useDialogs();
  const verify: VerifyKeys = useCallback(
    async (list) => {
      if (!account) return false;
      const changed = list.some((u) => u.changed);
      const ok = await confirm({
        title: changed ? "A key has changed" : "Check these keys first",
        destructive: changed,
        confirmLabel: "They match, continue",
        message: (
          <div className="space-y-2">
            <p>A new key is sealed to everyone who keeps access. Check each fingerprint with the person through another channel first.</p>
            <ul className="space-y-2">
              {list.map((u) => (
                <li key={u.userId}>
                  <strong>{u.email}</strong>
                  {u.changed && <span className="font-medium text-danger"> has a different key than when you checked it</span>}
                  <code className="mt-1 block break-all rounded-lg bg-panel p-2 font-mono text-xs ring-1 ring-line">{u.fingerprint}</code>
                </li>
              ))}
            </ul>
            <p className="text-xs text-muted">Cancel and nobody is removed.</p>
          </div>
        ),
      });
      if (ok) await pinKeys(account.accountKey, Object.fromEntries(list.map((u) => [u.userId, u.fingerprint])));
      return ok;
    },
    [account, confirm],
  );
  if (!account || !email) return null;
  return async () => ({ self: { email, publicKey: await publicKeyFromPrivate(account.privateKey) }, pins: await loadPins(account.accountKey), verify });
}

/** Your key fingerprint, worked out from your own private key, for colleagues to check before they share with you. */
export function OwnFingerprint() {
  const { account } = useSession();
  const [fp, setFp] = useState<{ value: string; serverDiffers: boolean } | null>(null);
  useEffect(() => {
    if (!account) return;
    void publicKeyFromPrivate(account.privateKey).then(async (pub) => setFp({ value: await fingerprint(pub), serverDiffers: !!account.serverKeyDiffers }));
  }, [account]);
  if (!fp) return null;
  return (
    <Card title="Your key fingerprint" icon={Fingerprint}>
      <div className="space-y-2 text-sm">
        <p className="text-muted">When someone shares with you, they see a fingerprint for you. Tell them this one through another channel so they can check it matches.</p>
        <code className="block break-all rounded-lg bg-panel p-2.5 font-mono text-xs ring-1 ring-line">{fp.value}</code>
        {fp.serverDiffers && <Notice tone="warn">The server holds a different public key for you than your own. Colleagues who share with you now would see another fingerprint; tell your administrator.</Notice>}
      </div>
    </Card>
  );
}
