"use client";

import { EntityIcon } from "@/components/entity-icon";
import {
  decryptFolderNameWith,
  decryptItemWith,
  decryptScopeTemplate,
  encryptItemWith,
  kidOf,
  openScopeKeys,
  type Keyring,
  type TemplateDef,
} from "@pm/crypto";
import { CalendarClock, Eye, Folder, Inbox, KeyRound, Pencil, Users } from "lucide-react";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { AppShell } from "@/components/app-shell";
import { Modal } from "@/components/modal";
import { Badge, Button, EmptyState, ErrorText, PageHeader } from "@/components/ui";
import { api, ApiError } from "@/lib/api";
import { emptyItem, folderList, subtitleOf, type FolderRow, type ItemData, type ItemRow } from "@/lib/items";
import { useSession } from "@/lib/session";
import { ItemDetail } from "../vault/item-detail";
import { ItemForm } from "../vault/item-form";
import { formatDate } from "@/lib/format";

interface Share {
  scope: { id: string; scopeType: "FOLDER" | "ITEM"; scopeId: string; keyVersion: number; vaultId: string; ownerEmail: string | null; level: "read" | "edit"; expiresAt: string | null };
  envelope: string;
  nested: { id: string; scopeType: "FOLDER" | "ITEM"; scopeId: string; keyVersion: number; parentWrap: string }[];
  folders: { id: string; parentId: string | null; revision: number; nameCt: string; templateId: string | null }[];
  items: { id: string; folderId: string | null; revision: number; keyVersion: number; wrappedDek: string; payloadCt: string; templateId: string | null; updatedAt: string }[];
  templates: { scopeKeyId: string; templateId: string; definitionCt: string }[];
}

/** A share, opened in this browser with my own key. */
interface Opened {
  share: Share;
  ring: Keyring;
  title: string;
  folders: Map<string, FolderRow>;
  items: (ItemRow & { wrappedDek: string })[];
  templates: Map<string, TemplateDef>;
}

/**
 * Folders and items other people shared with me. Each one is opened here with my private key: the server sends only
 * ciphertext, and the key of the share, sealed to me. Vaults shared as a whole open in the Vault view instead.
 */
export default function SharedWithMe() {
  const router = useRouter();
  const { status, account, vaults, setActiveVault } = useSession();
  const [opened, setOpened] = useState<Opened[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [view, setView] = useState<{ share: number; itemId: string } | null>(null);
  const [editing, setEditing] = useState<{ share: number; row: ItemRow & { wrappedDek: string }; data: ItemData } | null>(null);

  useEffect(() => {
    if (status === "anonymous" || status === "locked") router.replace("/login");
  }, [status, router]);

  const load = useCallback(async () => {
    if (!account) return;
    try {
      const { shares } = await api<{ shares: Share[] }>("GET", "/shared-with-me");
      const me = { privateKey: account.privateKey, publicKey: account.publicKey };
      const out: Opened[] = [];
      for (const share of shares) {
        const ring = await openScopeKeys(new Map(), share.nested, [{ scopeKeyId: share.scope.id, keyVersion: share.scope.keyVersion, envelope: share.envelope }], me);
        const folders = new Map<string, FolderRow>();
        for (const f of share.folders) folders.set(f.id, { id: f.id, parentId: f.parentId, revision: f.revision, templateId: f.templateId, name: await decryptFolderNameWith(ring, f, f.nameCt).catch(() => "(unreadable)") });
        const templates = new Map<string, TemplateDef>();
        for (const t of share.templates) {
          const def = await decryptScopeTemplate(ring, t.scopeKeyId, t.templateId, t.definitionCt).catch(() => null);
          if (def) templates.set(t.templateId, def);
        }
        const items: Opened["items"] = [];
        for (const i of share.items) {
          const data = await decryptItemWith<ItemData>(ring, i).catch(() => null);
          if (data) items.push({ id: i.id, revision: i.revision, keyVersion: i.keyVersion, folderId: i.folderId, templateId: i.templateId, updatedAt: i.updatedAt, data, wrappedDek: i.wrappedDek });
        }
        items.sort((a, b) => a.data.title.localeCompare(b.data.title));
        const title = share.scope.scopeType === "FOLDER" ? (folders.get(share.scope.scopeId)?.name ?? "Shared folder") : (items[0]?.data.title ?? "Shared item");
        out.push({ share, ring, title, folders, items, templates });
      }
      setOpened(out);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Could not open what was shared with you");
      setOpened([]);
    }
  }, [account]);
  useEffect(() => {
    if (status === "unlocked") void load();
  }, [status, load]);

  /** Saves an edit under the same key the item is stored with now (it stays where it is). */
  async function save() {
    if (!editing || !opened) return;
    const o = opened[editing.share]!;
    const kid = kidOf(editing.row.wrappedDek);
    const key = o.ring.get(kid);
    setError(null);
    try {
      if (!key) throw new Error("The key of this item is not available");
      const enc = await encryptItemWith(key, kid, editing.row.id, editing.row.revision + 1, { ...editing.data, title: editing.data.title.trim() });
      await api("PUT", `/items/${editing.row.id}`, { baseRevision: editing.row.revision, ...enc });
      setEditing(null);
      await load();
    } catch (e) {
      setError(e instanceof ApiError ? (e.code === "REVISION_CONFLICT" ? "It changed in the meantime; it was reloaded, try again." : e.message) : "Could not save");
      if (e instanceof ApiError && e.code === "REVISION_CONFLICT") await load();
    }
  }

  if (status !== "unlocked") return null;
  const wholeVaults = vaults.filter((v) => v.owner === false);
  const viewed = view && opened ? { o: opened[view.share]!, row: opened[view.share]!.items.find((i) => i.id === view.itemId) ?? null } : null;

  return (
    <AppShell>
      <PageHeader title="Shared with me" subtitle="Folders, items and vaults colleagues shared with you. They are opened in this browser with your own key." />
      <ErrorText error={error} />

      {wholeVaults.length > 0 && (
        <section aria-label="Shared vaults" className="space-y-2">
          <h2 className="text-sm font-semibold">Whole vaults</h2>
          <ul className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {wholeVaults.map((v) => (
              <li key={v.id} className="flex items-center gap-3 surface p-4 shadow-card">
                <span className="grid h-10 w-10 place-items-center rounded-xl bg-brand-soft text-brand">
                  <Users className="h-5 w-5" aria-hidden />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-semibold">{v.meta.name}</span>
                  <span className="block truncate text-xs text-muted">from {v.ownerEmail ?? "a colleague"}</span>
                </span>
                <Button
                  size="sm"
                  variant="soft"
                  onClick={() => {
                    setActiveVault(v.id);
                    router.push("/vault");
                  }}
                >
                  Open
                </Button>
              </li>
            ))}
          </ul>
        </section>
      )}

      {opened === null ? (
        <p className="text-sm text-muted">Opening shares…</p>
      ) : opened.length === 0 && wholeVaults.length === 0 ? (
        <EmptyState icon={Inbox} title="Nothing is shared with you yet.">
          When a colleague shares a folder, an item or a vault with you, it appears here.
        </EmptyState>
      ) : (
        <div className="space-y-4">
          {opened.map((o, idx) => (
            <section key={o.share.scope.id} aria-label={`Shared ${o.share.scope.scopeType === "FOLDER" ? "folder" : "item"} ${o.title}`} className="overflow-hidden surface">
              <header className="flex flex-wrap items-center gap-3 border-b border-line px-4 py-3">
                <span className="grid h-9 w-9 place-items-center rounded-xl bg-brand-soft text-brand">
                  {o.share.scope.scopeType === "FOLDER" ? <Folder className="h-4 w-4" aria-hidden /> : <KeyRound className="h-4 w-4" aria-hidden />}
                </span>
                <div className="min-w-0 flex-1">
                  <h2 className="truncate font-semibold">{o.title}</h2>
                  <p className="text-xs text-muted">Shared by {o.share.scope.ownerEmail ?? "a colleague"}</p>
                </div>
                <Badge tone={o.share.scope.level === "edit" ? "ok" : "neutral"}>{o.share.scope.level === "edit" ? "Read and edit" : "Read only"}</Badge>
                {o.share.scope.expiresAt && (
                  <Badge tone="warn">
                    <CalendarClock className="h-3 w-3" aria-hidden /> Until {formatDate(o.share.scope.expiresAt)}
                  </Badge>
                )}
              </header>
              {o.items.length === 0 ? (
                <p className="px-4 py-6 text-sm text-muted">Nothing in it yet.</p>
              ) : (
                <ul className="divide-y divide-line">
                  {o.items.map((r) => {
                    const tpl = r.templateId ? (o.templates.get(r.templateId) ?? null) : null;
                    const where = r.folderId && r.folderId !== o.share.scope.scopeId ? o.folders.get(r.folderId)?.name : null;
                    return (
                      <li key={r.id} className="flex items-center gap-3 px-4 py-2.5">
                        <EntityIcon icon={r.data.icon} name={r.data.title} size="sm" />
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-sm font-semibold">{r.data.title}</p>
                          <p className="truncate text-xs text-muted">
                            {[subtitleOf(r, tpl), where && `in ${where}`].filter(Boolean).join(", ")}
                          </p>
                        </div>
                        <button type="button" aria-label={`View ${r.data.title}`} title="View" onClick={() => setView({ share: idx, itemId: r.id })} className="grid h-8 w-8 place-items-center rounded-lg text-muted hover:bg-brand-soft hover:text-brand">
                          <Eye className="h-4 w-4" aria-hidden />
                        </button>
                        {o.share.scope.level === "edit" && (
                          <button
                            type="button"
                            aria-label={`Edit ${r.data.title}`}
                            title="Edit"
                            onClick={() => setEditing({ share: idx, row: r, data: { ...emptyItem, ...r.data } })}
                            className="grid h-8 w-8 place-items-center rounded-lg text-muted hover:bg-brand-soft hover:text-brand"
                          >
                            <Pencil className="h-4 w-4" aria-hidden />
                          </button>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
          ))}
        </div>
      )}

      {viewed?.row && (
        <Modal title={viewed.row.data.title} label={`Details of ${viewed.row.data.title}`} side onClose={() => setView(null)}>
          <div className="-mx-4 -my-4">
            <ItemDetail row={viewed.row} template={viewed.row.templateId ? (viewed.o.templates.get(viewed.row.templateId) ?? null) : null} folders={viewed.o.folders} canReveal canCopy />
          </div>
        </Modal>
      )}

      {editing && opened && (
        <Modal title={`Edit "${editing.row.data.title}"`} description="Saved under the key of this share; the owner sees the change and keeps the earlier version." side onClose={() => setEditing(null)}>
          <ItemForm
            data={editing.data}
            onChange={(d) => setEditing({ ...editing, data: d })}
            template={editing.row.templateId ? (opened[editing.share]!.templates.get(editing.row.templateId) ?? null) : null}
            folderId={editing.row.folderId}
            onFolderChange={() => undefined}
            folderOptions={folderList(opened[editing.share]!.folders).map(({ folder, depth }) => ({ id: folder.id, label: `${"— ".repeat(depth)}${folder.name}` }))}
            rootAllowed={false}
            folderLocked="Items shared with you stay where the owner keeps them."
            onSubmit={() => void save()}
            onCancel={() => setEditing(null)}
          />
        </Modal>
      )}
    </AppShell>
  );
}

