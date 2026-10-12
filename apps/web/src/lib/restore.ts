import { decodePayload, scopeKid } from "@pm/crypto";
import { folderList, folderPath, folderScopeOf, type ScopeInfo, type VaultData } from "./items";

/** A folder in the recycle bin, as the restore choices need it. */
export interface BinFolderRef {
  id: string;
  parentId: string | null;
  name: string;
}

/** Where something can come back. */
export type RestorePlan =
  /** Its folder is there: put it back, no question. */
  | { kind: "direct"; folderId: string | null; label: string }
  | {
      kind: "choose";
      /** The folders in the bin above it (top-most first), when restoring them is possible. */
      chain: { id: string; name: string }[] | null;
      /** Why the folders cannot come back with it, when they are in the bin but cannot. */
      chainBlocked: string | null;
      /** Live folders it fits in (the same key). */
      folders: { id: string; label: string }[];
      /** The top level of the vault fits. */
      topAllowed: boolean;
    }
  /** Its key is gone with an erased shared folder: it can only be erased. */
  | { kind: "stuck"; reason: string };

const kidOf = (ct: string): string | null => {
  try {
    return decodePayload(ct).kid;
  } catch {
    return null;
  }
};

/**
 * Where a deleted item may come back. Its stored ciphertext keeps the key it was deleted under, so it fits only where
 * that key applies: the vault key at the top level and in folders that are not shared, a shared folder's own key inside
 * it. An item shared on its own needs the place its own share key was wrapped for. Mirrors what the server checks.
 */
export function restorePlan(item: { id: string; folderId: string | null; wrappedDek: string }, bin: BinFolderRef[], data: Pick<VaultData, "folders" | "scopes">): RestorePlan {
  const own = data.scopes.get(item.id);
  const need = own && own.scopeType === "ITEM" ? kidOf(own.parentWrap) : kidOf(item.wrappedDek);
  const stuck: RestorePlan = { kind: "stuck", reason: "The shared folder it was in was erased for good, so it cannot be opened anywhere else. You can only delete it permanently." };
  if (!need) return stuck;
  const fits = (scope: ScopeInfo | null) => (scope ? scopeKid(scope.id, scope.keyVersion) === need : need.startsWith("vk:"));
  const topAllowed = fits(null);

  if (item.folderId === null && topAllowed) return { kind: "direct", folderId: null, label: "the top level" };
  if (item.folderId && data.folders.has(item.folderId) && fits(folderScopeOf(data, item.folderId))) return { kind: "direct", folderId: item.folderId, label: folderPath(data.folders, item.folderId) };

  const folders = folderList(data.folders)
    .filter(({ folder }) => fits(folderScopeOf(data, folder.id)))
    .map(({ folder }) => ({ id: folder.id, label: folderPath(data.folders, folder.id) }));

  // Its own folder (and those above) in the bin: they can come back with it if its key applies there.
  let chain: { id: string; name: string }[] | null = null;
  let chainBlocked: string | null = null;
  const binned = new Map(bin.map((f) => [f.id, f]));
  if (item.folderId && binned.has(item.folderId)) {
    const found: BinFolderRef[] = [];
    let liveParent: string | null = null;
    for (let f: string | null = item.folderId, i = 0; f && i < 64; i++) {
      const b = binned.get(f);
      if (b) {
        found.push(b);
        f = b.parentId;
      } else {
        if (data.folders.has(f)) liveParent = f;
        break;
      }
    }
    // Folders in the bin keep their share keys, so the nearest shared one among them still decides.
    let scope: ScopeInfo | null = null;
    for (const b of found) {
      const s = data.scopes.get(b.id);
      if (s && s.scopeType === "FOLDER") {
        scope = s;
        break;
      }
    }
    if (!scope && liveParent) scope = folderScopeOf(data, liveParent);
    if (fits(scope)) chain = [...found].reverse().map((b) => ({ id: b.id, name: b.name }));
    else chainBlocked = "Its folder can no longer hold it: that part of the vault is now protected by another key.";
  }

  if (!folders.length && !topAllowed && !chain) return stuck;
  return { kind: "choose", chain, chainBlocked, folders, topAllowed };
}

/** Where a deleted folder may come back: in place, or (when its parent is in the bin too) with its parents or at the top. */
export function folderRestorePlan(folder: { id: string; parentId: string | null }, bin: BinFolderRef[], data: Pick<VaultData, "folders">): { kind: "direct" } | { kind: "choose"; chain: { id: string; name: string }[] } {
  if (!folder.parentId || data.folders.has(folder.parentId)) return { kind: "direct" };
  const binned = new Map(bin.map((f) => [f.id, f]));
  const chain: BinFolderRef[] = [];
  for (let f: string | null = folder.parentId, i = 0; f && i < 64; i++) {
    const b = binned.get(f);
    if (!b) break;
    chain.push(b);
    f = b.parentId;
  }
  // Its parent was erased for good: it can only come back at the top level, which is what the server does anyway.
  if (!chain.length) return { kind: "direct" };
  return { kind: "choose", chain: chain.reverse().map((b) => ({ id: b.id, name: b.name })) };
}
