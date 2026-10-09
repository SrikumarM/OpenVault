"use client";

import { deriveLoginAuthKey, encryptVaultMeta, type LoginKeys, type OpenedVault } from "@pm/crypto";
import { Pencil, ShieldAlert, Trash2 } from "lucide-react";
import { useState, type FormEvent } from "react";
import { Badge, Button, Card, ErrorText, Field, Notice } from "@/components/ui";
import { api, ApiError } from "@/lib/api";
import { useSession } from "@/lib/session";

async function stepUp(password: string): Promise<void> {
  const keys = await api<LoginKeys>("GET", "/auth/keys");
  await api("POST", "/auth/step-up", { authKey: await deriveLoginAuthKey(password, keys.kdfSalt, keys.kdfParams) });
}

const msg = (e: unknown) => (e instanceof ApiError ? e.message : "That did not work");

/** Name, ownership and the dangerous things you can do to a whole vault. */
export function VaultSettingsPanel({ vault, itemCount }: { vault: OpenedVault; itemCount: number }) {
  const { reloadVaults } = useSession();
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmName, setConfirmName] = useState("");
  const owner = vault.owner !== false;

  async function rename(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const name = String(new FormData(e.currentTarget).get("name") ?? "").trim();
    if (!name) return setError("Give the vault a name.");
    setError(null);
    setNotice(null);
    try {
      const keyVersion = Math.max(...vault.keys.keys());
      await api("PUT", `/vaults/${vault.id}/meta`, { keyVersion, metaCt: await encryptVaultMeta(vault.keys.get(keyVersion)!, keyVersion, vault.id, { name }) });
      await reloadVaults();
      setNotice(`The vault is now called "${name}".`);
    } catch (err) {
      setError(msg(err));
    }
  }

  async function remove(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const password = String(new FormData(e.currentTarget).get("password") ?? "");
    setError(null);
    setNotice(null);
    try {
      await stepUp(password);
      await api("DELETE", `/vaults/${vault.id}`);
      await reloadVaults(); // the app falls back to another vault
    } catch (err) {
      setError(msg(err));
    }
  }

  return (
    <div className="space-y-4">
      <ErrorText error={error} />
      {notice && <Notice tone="ok">{notice}</Notice>}

      <Card title="This vault" icon={Pencil}>
        <p className="mb-4 flex flex-wrap items-center gap-2 text-sm text-muted">
          <Badge tone={owner ? "brand" : "neutral"}>{owner ? "you own it" : "shared with you"}</Badge>
          <span>
            {vault.members ?? 1} {(vault.members ?? 1) === 1 ? "person can" : "people can"} open it · {itemCount} {itemCount === 1 ? "item" : "items"}
          </span>
        </p>
        <form onSubmit={rename} className="flex flex-wrap items-end gap-3" key={vault.meta.name}>
          <div className="min-w-56 flex-1">
            <Field name="name" label="Vault name" required maxLength={60} defaultValue={vault.meta.name} autoComplete="off" hint="The name is encrypted too; the server never sees it." />
          </div>
          <Button type="submit" variant="soft">
            Rename
          </Button>
        </form>
      </Card>

      {owner && (
        <section className="rounded-2xl border border-danger/40 bg-danger-soft/40 p-5">
          <h2 className="mb-1 flex items-center gap-2 text-base font-semibold text-danger">
            <ShieldAlert className="h-4 w-4" aria-hidden /> Delete this vault
          </h2>
          <p className="mb-4 text-sm">
            This erases every item, folder, template, file and the recycle bin for everyone who has access, and cannot be undone. {(vault.members ?? 1) > 1 && "The other people are told that their access ended."} Export first if you may need it.
          </p>
          <form onSubmit={remove} className="space-y-3">
            <Field label={`Type the vault name (${vault.meta.name}) to confirm`} value={confirmName} onChange={(e) => setConfirmName(e.target.value)} autoComplete="off" />
            <Field name="password" type="password" label="Master password (to delete the vault)" required autoComplete="current-password" />
            <Button type="submit" variant="danger" icon={Trash2} disabled={confirmName !== vault.meta.name}>
              Delete vault permanently
            </Button>
          </form>
        </section>
      )}
    </div>
  );
}
