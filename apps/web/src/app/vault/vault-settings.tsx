"use client";

import { encryptVaultMeta, type OpenedVault } from "@pm/crypto";
import { Pencil } from "lucide-react";
import { useId, useState, type FormEvent } from "react";
import { Badge, Button, Card, ErrorText, FieldRow, Notice, hintId, inputClass } from "@/components/ui";
import { api, ApiError } from "@/lib/api";
import { useSession } from "@/lib/session";

const msg = (e: unknown) => (e instanceof ApiError ? e.message : "That did not work");

/** The vault's name and who can open it. Colour, description and deleting are in the menu next to the vault name. */
export function VaultSettingsPanel({ vault, itemCount }: { vault: OpenedVault; itemCount: number }) {
  const { reloadVaults } = useSession();
  const nameId = useId();
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const owner = vault.owner !== false;

  async function rename(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const name = String(new FormData(e.currentTarget).get("name") ?? "").trim();
    if (!name) return setError("Give the vault a name.");
    setError(null);
    setNotice(null);
    try {
      const keyVersion = Math.max(...vault.keys.keys());
      await api("PUT", `/vaults/${vault.id}/meta`, { keyVersion, metaCt: await encryptVaultMeta(vault.keys.get(keyVersion)!, keyVersion, vault.id, { ...vault.meta, name }) });
      await reloadVaults();
      setNotice(`The vault is now called "${name}".`);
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
          <Badge tone={owner ? "brand" : "neutral"}>{owner ? "your vault" : `shared by ${vault.ownerEmail ?? "someone else"}`}</Badge>
          <span>
            {vault.members ?? 1} {(vault.members ?? 1) === 1 ? "person can" : "people can"} open it, {itemCount} {itemCount === 1 ? "item" : "items"}
          </span>
        </p>
        <form onSubmit={rename} key={vault.meta.name}>
          <FieldRow id={nameId} label="Vault name" hint="The name is encrypted too; the server never sees it.">
            <input id={nameId} name="name" required maxLength={60} defaultValue={vault.meta.name} autoComplete="off" aria-describedby={hintId(nameId)} className={inputClass + " min-w-0 flex-1"} />
            <Button type="submit" variant="soft">
              Rename
            </Button>
          </FieldRow>
        </form>
      </Card>
    </div>
  );
}
