import { decryptItem, type OpenedVault } from "@pm/crypto";
import { api } from "./api";

export interface LoginData {
  title: string;
  username: string;
  password: string;
  url: string;
  notes: string;
}
export interface ItemRow {
  id: string;
  revision: number;
  keyVersion: number;
  updatedAt: string;
  data: LoginData;
}

interface ChangeItem {
  id: string;
  revision: number;
  keyVersion: number;
  wrappedDek: string | null;
  payloadCt: string | null;
  updatedAt: string;
  deleted: boolean;
}

/** Pulls every change from the server and decrypts the live items in the browser. */
export async function fetchItems(vault: OpenedVault): Promise<Map<string, ItemRow>> {
  const rows = new Map<string, ItemRow>();
  let cursor = 0;
  for (;;) {
    const page = await api<{ items: ChangeItem[]; cursor: number; hasMore: boolean }>("GET", `/vaults/${vault.id}/changes?cursor=${cursor}&limit=200`);
    for (const it of page.items) {
      if (it.deleted || !it.wrappedDek || !it.payloadCt) {
        rows.delete(it.id);
        continue;
      }
      const data = await decryptItem<LoginData>(vault.keys, { ...it, wrappedDek: it.wrappedDek, payloadCt: it.payloadCt });
      rows.set(it.id, { id: it.id, revision: it.revision, keyVersion: it.keyVersion, updatedAt: it.updatedAt, data });
    }
    cursor = page.cursor;
    if (!page.hasMore) return rows;
  }
}
