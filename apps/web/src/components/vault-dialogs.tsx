"use client";

import {
  createVault,
  encryptTemplate,
  encryptVaultMeta,
  findSnapshot,
  rewrapItemForVault,
  vaultKid,
  VAULT_COLORS,
  type ItemKeys,
  type OpenedVault,
  type VaultColor,
  type VaultMeta,
} from "@pm/crypto";
import { clsx } from "clsx";
import { Check } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { api, ApiError } from "@/lib/api";
import { emptyVaultData, folderList, folderScopeOf, loadVaultData, type ItemRow, type VaultData } from "@/lib/items";
import { templateIdInVault } from "@/lib/libraries";
import { useSession } from "@/lib/session";
import { CANCELLED, useStepUp } from "@/lib/step-up";
import { IconPicker } from "./icon-picker";
import { Modal } from "./modal";
import { Button, ErrorText, Field, inputClass } from "./ui";
import { TemplateSelect, type PickerValue } from "./template-select";
import { COLOR_NAMES, tint, vaultColor, VaultEdge } from "./vault-edge";

const msg = (e: unknown) => (e instanceof ApiError ? e.message : "That did not work");
const newest = (v: OpenedVault) => {
  const keyVersion = Math.max(...v.keys.keys());
  return { keyVersion, key: v.keys.get(keyVersion)! };
};

/** Six swatches as a radio group: arrow keys move between them, each is named for screen readers. */
function TintPicker({ value, onChange }: { value: VaultColor; onChange: (c: VaultColor) => void }) {
  return (
    <fieldset>
      <legend className="mb-1.5 text-sm font-medium">Colour</legend>
      <div className="flex flex-wrap gap-2">
        {VAULT_COLORS.map((c) => (
          <label key={c} className="cursor-pointer">
            <input type="radio" name="color" value={c} checked={value === c} onChange={() => onChange(c)} className="peer sr-only" aria-label={COLOR_NAMES[c]} />
            <span
              title={COLOR_NAMES[c]}
              className="grid h-8 w-8 place-items-center rounded-md border border-line transition peer-checked:border-ink peer-focus-visible:ring-2 peer-focus-visible:ring-brand peer-focus-visible:ring-offset-2 peer-focus-visible:ring-offset-panel"
            >
              <span className="grid h-5 w-5 place-items-center rounded" style={{ background: tint(c) }}>
                {value === c && <Check className="h-3.5 w-3.5 text-white" aria-hidden />}
              </span>
            </span>
          </label>
        ))}
      </div>
      <p className="mt-1.5 text-xs text-muted">Shown as a thin edge next to the name, so you always see which vault is open.</p>
    </fieldset>
  );
}

/** Create a vault, or change the name, colour and description of one. All three are encrypted with the vault key. */
export function VaultDetailsDialog({ vault, onClose, onSaved }: { vault?: OpenedVault; onClose: () => void; onSaved?: (id: string) => void }) {
  const { account, reloadVaults, setActiveVault } = useSession();
  const [color, setColor] = useState<VaultColor>(vault ? vaultColor(vault) : "teal");
  const [icon, setIcon] = useState<string | undefined>(vault?.meta.icon);
  const [name, setName] = useState(vault?.meta.name ?? "");
  const [template, setTemplate] = useState<PickerValue>({ kind: "login" });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const description = String(f.get("description") ?? "").trim();
    // Start from what is there, so a field this dialog does not show is kept.
    const { description: _old, icon: _oldIcon, ...kept } = vault?.meta ?? ({} as Partial<VaultMeta>);
    const meta: VaultMeta = { ...kept, name: String(f.get("name") ?? "").trim(), color, ...(description ? { description } : {}), ...(icon ? { icon } : {}) };
    if (!meta.name) return setError("Give the vault a name.");
    if (!account) return;
    setBusy(true);
    setError(null);
    try {
      let id: string;
      if (vault) {
        id = vault.id;
        const { key, keyVersion } = newest(vault);
        await api("PUT", `/vaults/${id}/meta`, { keyVersion, metaCt: await encryptVaultMeta(key, keyVersion, id, meta) });
      } else {
        id = crypto.randomUUID();
        const made = await createVault(id, account.publicKey, meta);
        await api("POST", "/vaults", made.request);
        // The template for new items: its copy is made in the new vault with the key just created.
        if (template.kind === "library") {
          const fresh = { id, kind: "STANDARD" as const, meta, keys: new Map([[1, made.vaultKey]]), owner: true };
          await api("PUT", `/vaults/${id}/template`, { templateId: await templateIdInVault(template, fresh, emptyVaultData()) });
        }
      }
      await reloadVaults();
      if (!vault) setActiveVault(id);
      onSaved?.(id);
      onClose();
    } catch (err) {
      setError(msg(err));
      setBusy(false);
    }
  }

  return (
    <Modal title={vault ? "Vault details" : "New vault"} description="The name, colour, icon and description are encrypted in your browser." size="sm" onClose={onClose}>
      <form onSubmit={submit} className="space-y-4">
        <ErrorText error={error} />
        <Field name="name" label="Name" required maxLength={60} autoFocus value={name} onChange={(e) => setName(e.target.value)} autoComplete="off" placeholder="For example: Infrastructure" />
        <TintPicker value={color} onChange={setColor} />
        <IconPicker value={icon} onChange={setIcon} name={name} tint={color} />
        {!vault && <TemplateSelect label="Template for new items" value={template} onChange={setTemplate} hint="Offered first when you add an item. You can change it later in the vault's menu." />}
        <label className="block space-y-1.5">
          <span className="text-sm font-medium">Description (optional)</span>
          <textarea name="description" rows={2} maxLength={200} defaultValue={vault?.meta.description ?? ""} className={inputClass} placeholder="What belongs here" />
        </label>
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" disabled={busy}>
            {vault ? "Save" : "Create vault"}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

/**
 * Deleting a vault removes it for everyone, so the dialog says what goes and asks for the vault's name; the account
 * password follows in a popup when the server wants a fresh confirmation. Your last vault cannot go.
 */
export function DeleteVaultDialog({ vault, onClose, onDeleted }: { vault: OpenedVault; onClose: () => void; onDeleted?: () => void }) {
  const { vaults, reloadVaults } = useSession();
  const { run } = useStepUp();
  const [typed, setTyped] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [counts, setCounts] = useState<{ items: number; folders: number } | null>(null);
  const last = vaults.filter((v) => v.owner !== false).length <= 1;
  const others = Math.max(0, (vault.members ?? 1) - 1);

  useEffect(() => {
    loadVaultData(vault)
      .then((d) => setCounts({ items: d.items.size, folders: d.folders.size }))
      .catch(() => setCounts(null));
  }, [vault]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      if ((await run(() => api("DELETE", `/vaults/${vault.id}`))) === CANCELLED) return setBusy(false);
      await reloadVaults();
      onDeleted?.();
      onClose();
    } catch (err) {
      setError(msg(err));
      setBusy(false);
    }
  }

  const what = counts ? `${counts.items} ${counts.items === 1 ? "item" : "items"}, ${counts.folders} ${counts.folders === 1 ? "folder" : "folders"}` : "Every item and folder";
  return (
    <Modal title={`Delete "${vault.meta.name}"?`} size="sm" onClose={onClose}>
      <form onSubmit={submit} className="space-y-4">
        <p className="text-sm">
          Deletes {what} and their history for everyone.{" "}
          {others > 0 && (
            <>
              {others} {others === 1 ? "other person loses" : "other people lose"} access.{" "}
            </>
          )}
          This cannot be undone.
        </p>
        <ErrorText error={error} />
        {last ? (
          <p className="text-sm text-muted">Keep at least one vault. Create another first.</p>
        ) : (
          <>
            <Field label={`Type the vault name (${vault.meta.name}) to confirm`} value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" />
          </>
        )}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="danger" disabled={last || busy || typed.trim() !== vault.meta.name}>
            Delete vault
          </Button>
        </div>
      </form>
    </Modal>
  );
}

/**
 * Moves an item, with its history and files, to another vault. Only the small keys are wrapped again for the
 * destination; the encrypted contents do not change. Its template comes along as a copy in the destination vault.
 */
export function MoveToVaultDialog({ vault, data, row, onClose, onMoved }: { vault: OpenedVault; data: VaultData; row: ItemRow; onClose: () => void; onMoved: (to: OpenedVault) => void }) {
  const { vaults } = useSession();
  const targets = vaults.filter((v) => v.id !== vault.id);
  const [to, setTo] = useState<OpenedVault | null>(targets[0] ?? null);
  const [dest, setDest] = useState<VaultData | null>(null);
  const [folderId, setFolderId] = useState<string>("");
  const [keys, setKeys] = useState<ItemKeys | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api<ItemKeys>("GET", `/items/${row.id}/keys`).then(setKeys, (e) => setError(msg(e)));
  }, [row.id]);
  useEffect(() => {
    setDest(null);
    setFolderId("");
    if (to) loadVaultData(to).then(setDest, (e) => setError(msg(e)));
  }, [to]);

  async function move() {
    if (!to || !dest || !keys) return;
    setBusy(true);
    setError(null);
    try {
      const { key, keyVersion } = newest(to);
      let templateId: string | null = null;
      const tpl = row.templateId ? data.templates.get(row.templateId) : undefined;
      if (tpl) {
        const have = tpl.def.source ? findSnapshot(dest.templates.values(), tpl.def.source) : null;
        if (have) templateId = have.id;
        else {
          templateId = crypto.randomUUID();
          await api("POST", `/vaults/${to.id}/templates`, { id: templateId, definitionCt: await encryptTemplate(key, keyVersion, templateId, 1, tpl.def) });
        }
      }
      const r = await rewrapItemForVault(data.ring, keys, key, vaultKid(keyVersion));
      await api("POST", `/items/${row.id}/relocate`, { baseRevision: row.revision, vaultId: to.id, folderId: folderId || null, templateId, keyVersion, ...r });
      onMoved(to);
    } catch (err) {
      setError(err instanceof ApiError && err.code === "SCOPE_BOUNDARY" ? "Shared items stay in their vault. Stop sharing it first." : msg(err));
      setBusy(false);
    }
  }

  const folders = dest ? folderList(dest.folders).filter(({ folder }) => !folderScopeOf(dest, folder.id)) : [];
  const v = keys?.versions.length ?? 0;
  const a = keys?.attachments.length ?? 0;
  return (
    <Modal title={`Move "${row.data.title}" to another vault`} size="md" onClose={onClose}>
      <div className="space-y-4">
        <ErrorText error={error} />
        {targets.length === 0 ? (
          <p className="text-sm text-muted">You have no other vault to move it to. Create one from the sidebar first.</p>
        ) : (
          <div className="grid gap-4 sm:grid-cols-2">
            <fieldset>
              <legend className="mb-1.5 text-sm font-medium">Vault</legend>
              <ul className="max-h-60 space-y-px overflow-auto rounded-lg border border-line p-1">
                {targets.map((t) => (
                  <li key={t.id}>
                    <label className={clsx("flex cursor-pointer items-center gap-2.5 rounded-md px-2.5 py-2 text-sm", to?.id === t.id ? "bg-brand-soft font-semibold" : "hover:bg-raised")}>
                      <input type="radio" name="vault" className="sr-only" checked={to?.id === t.id} onChange={() => setTo(t)} />
                      <VaultEdge vault={t} />
                      <span className="min-w-0 flex-1 truncate">{t.meta.name}</span>
                      {t.owner === false && <span className="truncate text-xs text-muted">{t.ownerEmail}</span>}
                    </label>
                  </li>
                ))}
              </ul>
            </fieldset>
            <label className="block space-y-1.5">
              <span className="text-sm font-medium">Folder</span>
              <select value={folderId} onChange={(e) => setFolderId(e.target.value)} className={inputClass} disabled={!dest}>
                <option value="">Vault root</option>
                {folders.map(({ folder, depth }) => (
                  <option key={folder.id} value={folder.id}>
                    {"— ".repeat(depth)}
                    {folder.name}
                  </option>
                ))}
              </select>
              <span className="block text-xs text-muted">Shared folders are not offered: their people would get the item without being asked.</span>
            </label>
          </div>
        )}
        {keys && to && (
          <p className="text-sm text-muted">
            Moves the item{v > 0 && `, its ${v} earlier ${v === 1 ? "version" : "versions"}`}
            {a > 0 && ` and ${a} ${a === 1 ? "file" : "files"}`}. People with access to {vault.meta.name} lose it there.
          </p>
        )}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={() => void move()} disabled={busy || !to || !dest || !keys}>
            Move item
          </Button>
        </div>
      </div>
    </Modal>
  );
}
