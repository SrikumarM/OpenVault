import { ConflictException, Injectable } from "@nestjs/common";
import type { Prisma, ScopeKey, ScopeType } from "@prisma/client";
import { PrismaService } from "../common/prisma.service";

type Db = Prisma.TransactionClient | PrismaService;

/**
 * The key id in the header of a stored ciphertext. Clients send payloads as base64url of a JSON object and the server
 * stores the decoded bytes, so a stored value is that JSON (`{"v":1,"alg":"A256GCM","kid":"vk:3",...}`). Not secret.
 */
export function kidOf(ct: Buffer | Uint8Array | null | undefined): string | null {
  if (!ct || ct.length === 0) return null;
  try {
    const o = JSON.parse(Buffer.from(ct).toString("utf8")) as { kid?: unknown };
    return typeof o.kid === "string" ? o.kid : null;
  } catch {
    return null;
  }
}

export const scopeKid = (s: { id: string; keyVersion: number }) => `sk:${s.id}:${s.keyVersion}`;

export const wrongKey = (message = "This was encrypted with the wrong key for where it is stored; reload and try again") =>
  new ConflictException({ code: "WRONG_KEY", message });
export const keyStale = () => new ConflictException({ code: "KEY_VERSION_STALE", message: "The vault key was rotated; reload and retry" });
export const scopeBoundary = () =>
  new ConflictException({ code: "SCOPE_BOUNDARY", message: "Moving in or out of a shared folder or item is not possible; stop sharing first, or keep it inside" });

/** Everything a scope key protects, as rows (only the wrapped keys are ever replaced). */
export interface GovernedRows {
  items: { id: string; revision: number; wrappedDek: Buffer }[];
  versions: { id: string; itemId: string; revision: number; wrappedDek: Buffer }[];
  attachments: { id: string; wrappedKey: Buffer }[];
  folders: { id: string; revision: number; nameCt: Buffer }[];
  scopes: { id: string; keyVersion: number; parentWrap: Buffer }[];
}

/** The folder tree and the scope keys of one vault, loaded once to answer "which key protects this?". */
export class VaultScopes {
  constructor(
    readonly vaultKeyVersion: number,
    readonly parents: Map<string, string | null>,
    readonly byScopeId: Map<string, ScopeKey>,
  ) {}

  /** The nearest shared folder at or above `folderId` (not counting `except`). */
  folderScope(folderId: string | null | undefined, except?: string): ScopeKey | null {
    let f = folderId ?? null;
    for (let i = 0; f && i < 64; i++) {
      const s = this.byScopeId.get(f);
      if (s && s.scopeType === "FOLDER" && s.id !== except) return s;
      f = this.parents.get(f) ?? null;
    }
    return null;
  }

  /** The key that protects an item: its own scope if the item itself is shared, else its folder's. */
  itemScope(folderId: string | null | undefined, itemId?: string): ScopeKey | null {
    if (itemId) {
      const own = this.byScopeId.get(itemId);
      if (own && own.scopeType === "ITEM") return own;
    }
    return this.folderScope(folderId);
  }

  /** The parent key of a scope: the nearest shared folder above it, or the vault key (null). */
  parentOf(scopeType: ScopeType, scopeId: string, itemFolderId?: string | null, except?: string): ScopeKey | null {
    return scopeType === "ITEM" ? this.folderScope(itemFolderId ?? null, except) : this.folderScope(this.parents.get(scopeId) ?? null, except);
  }

  kidFor(scope: ScopeKey | null): string {
    return scope ? scopeKid(scope) : `vk:${this.vaultKeyVersion}`;
  }
}

@Injectable()
export class ScopeService {
  constructor(private readonly prisma: PrismaService) {}

  async load(vaultId: string, db: Db = this.prisma): Promise<VaultScopes> {
    const [folders, scopes, max] = await Promise.all([
      db.folder.findMany({ where: { vaultId }, select: { id: true, parentId: true } }),
      db.scopeKey.findMany({ where: { vaultId } }),
      db.keyEnvelope.aggregate({ where: { vaultId }, _max: { keyVersion: true } }),
    ]);
    return new VaultScopes(max._max.keyVersion ?? 1, new Map(folders.map((f) => [f.id, f.parentId])), new Map(scopes.map((s) => [s.scopeId, s])));
  }

  /** Item keys must be wrapped by the key of where the item lives: the vault key, or the shared folder/item's key. */
  async assertItemKey(vaultId: string, folderId: string | null | undefined, itemId: string, wrappedDek: Buffer, keyVersion: number, db: Db = this.prisma): Promise<void> {
    const vs = await this.load(vaultId, db);
    const want = vs.itemScope(folderId, itemId);
    const got = kidOf(wrappedDek);
    if (want ? got !== scopeKid(want) : !!got?.startsWith("sk:")) throw wrongKey(); // outside shared parts: never a scope key
    // ...and only the current vault key: a replaced one is sealed to nobody any more, so the item could not be opened again.
    if (!want && (keyVersion !== vs.vaultKeyVersion || (got?.startsWith("vk:") && got !== vs.kidFor(null)))) throw keyStale();
  }

  /** Folder names likewise follow the nearest shared folder at or above them. */
  async assertFolderKey(vaultId: string, folderId: string, parentId: string | null | undefined, nameCt: Buffer, db: Db = this.prisma): Promise<void> {
    const vs = await this.load(vaultId, db);
    const own = vs.byScopeId.get(folderId);
    const want = own && own.scopeType === "FOLDER" ? own : vs.folderScope(parentId ?? null);
    const got = kidOf(nameCt);
    if (want ? got !== scopeKid(want) : !!got?.startsWith("sk:")) throw wrongKey(); // outside shared parts: never a scope key
    if (!want && got?.startsWith("vk:") && got !== vs.kidFor(null)) throw keyStale();
  }

  /** An item or folder may not cross the edge of a shared folder (its keys would have to move too). */
  async assertSameScope(vaultId: string, fromFolderId: string | null, toFolderId: string | null, db: Db = this.prisma): Promise<void> {
    const vs = await this.load(vaultId, db);
    if ((vs.folderScope(fromFolderId)?.id ?? null) !== (vs.folderScope(toFolderId)?.id ?? null)) throw scopeBoundary();
  }

  /** Folder moves: the folder's own position decides what protects it (it may itself be a shared folder). */
  async assertFolderMove(vaultId: string, folderId: string, fromParent: string | null, toParent: string | null, db: Db = this.prisma): Promise<void> {
    const vs = await this.load(vaultId, db);
    const before = vs.folderScope(fromParent)?.id ?? null;
    const after = vs.folderScope(toParent)?.id ?? null;
    if (before !== after) throw scopeBoundary();
    void folderId;
  }

  /**
   * What the key of a (possibly not yet existing) scope protects: every object whose nearest scope is that one.
   * Items in the recycle bin are included through their DELETE versions; purged tombstones are not.
   */
  async governed(vaultId: string, scopeType: ScopeType, scopeId: string, db: Db = this.prisma, pretend?: { id: string }): Promise<GovernedRows> {
    const vs = await this.load(vaultId, db);
    const existing = vs.byScopeId.get(scopeId);
    const me = existing ?? ({ id: pretend?.id ?? "__new__", scopeType, scopeId, keyVersion: 0 } as ScopeKey);
    // Answer as if this scope exists (it may not yet).
    const scopes = new VaultScopes(vs.vaultKeyVersion, vs.parents, new Map(vs.byScopeId).set(scopeId, me));
    const isMine = (s: ScopeKey | null) => s?.scopeId === scopeId;

    let folderIds: string[] = [];
    let itemFilter: Prisma.ItemWhereInput;
    if (scopeType === "FOLDER") {
      folderIds = [scopeId];
      for (let i = 0; i < folderIds.length && folderIds.length < 20000; i++) {
        for (const [id, parent] of vs.parents) if (parent === folderIds[i] && !folderIds.includes(id)) folderIds.push(id);
      }
      itemFilter = { vaultId, folderId: { in: folderIds } };
    } else {
      itemFilter = { vaultId, id: scopeId };
    }

    const itemRows = await db.item.findMany({ where: { ...itemFilter, OR: [{ deletedAt: null }, { binned: true }] }, select: { id: true, folderId: true, revision: true, wrappedDek: true, deletedAt: true } });
    const mine = itemRows.filter((i) => isMine(scopes.itemScope(i.folderId, i.id)));
    const ids = mine.map((i) => i.id);
    const [versions, attachments, folderRows] = await Promise.all([
      db.itemVersion.findMany({ where: { itemId: { in: ids } }, select: { id: true, itemId: true, revision: true, wrappedDek: true } }),
      db.attachment.findMany({ where: { itemId: { in: ids }, deletedAt: null }, select: { id: true, wrappedKey: true } }),
      folderIds.length ? db.folder.findMany({ where: { id: { in: folderIds }, OR: [{ deletedAt: null }, { binned: true }] }, select: { id: true, revision: true, nameCt: true } }) : Promise.resolve([]),
    ]);
    const folders = folderRows.filter((f) => {
      const own = scopes.byScopeId.get(f.id);
      return isMine(own && own.scopeType === "FOLDER" ? own : scopes.folderScope(vs.parents.get(f.id) ?? null));
    });
    // Shared folders/items directly inside this one: their keys are wrapped by this key.
    const childScopes = [...vs.byScopeId.values()].filter((s) => {
      if (s.scopeId === scopeId) return false;
      const folderOfItem = s.scopeType === "ITEM" ? itemRows.find((i) => i.id === s.scopeId)?.folderId : undefined;
      if (s.scopeType === "ITEM" && folderOfItem === undefined) return false;
      return isMine(scopes.parentOf(s.scopeType, s.scopeId, folderOfItem, s.id));
    });
    return {
      items: mine.filter((i) => !i.deletedAt).map((i) => ({ id: i.id, revision: i.revision, wrappedDek: i.wrappedDek })),
      versions,
      attachments,
      folders: folders.map((f) => ({ id: f.id, revision: f.revision, nameCt: f.nameCt })),
      scopes: childScopes.map((s) => ({ id: s.id, keyVersion: s.keyVersion, parentWrap: s.parentWrap })),
    };
  }

  /**
   * Checks that a re-wrap covers exactly what the key protects and that every new ciphertext is under `kid`, then
   * writes it. Payloads are never touched; folder and item rows get a new sync sequence so other devices pick it up.
   */
  async applyRewrap(
    tx: Prisma.TransactionClient,
    vaultId: string,
    current: GovernedRows,
    body: { items: { id: string; baseRevision: number; wrappedDek: string }[]; versions: { id: string; wrappedDek: string }[]; attachments: { id: string; wrappedKey: string }[]; folders: { id: string; baseRevision: number; nameCt: string }[]; scopes: { id: string; parentWrap: string }[] },
    kid: string,
    nextSeq: () => Promise<number>,
  ): Promise<void> {
    const same = (a: string[], b: string[]) => a.length === b.length && new Set(a).size === a.length && a.every((x) => b.includes(x));
    const stale = () => new ConflictException({ code: "SCOPE_CHANGED", message: "Something in the shared folder changed in the meantime; reload and try again" });
    if (!same(body.items.map((i) => i.id), current.items.map((i) => i.id))) throw stale();
    if (!same(body.versions.map((i) => i.id), current.versions.map((i) => i.id))) throw stale();
    if (!same(body.attachments.map((i) => i.id), current.attachments.map((i) => i.id))) throw stale();
    if (!same(body.folders.map((i) => i.id), current.folders.map((i) => i.id))) throw stale();
    if (!same(body.scopes.map((i) => i.id), current.scopes.map((i) => i.id))) throw stale();
    const b = (s: string) => Buffer.from(s, "base64url");
    const all = [...body.items.map((i) => i.wrappedDek), ...body.versions.map((v) => v.wrappedDek), ...body.attachments.map((a) => a.wrappedKey), ...body.folders.map((f) => f.nameCt), ...body.scopes.map((s) => s.parentWrap)];
    if (all.some((ct) => kidOf(b(ct)) !== kid)) throw wrongKey("Everything shared must be re-wrapped with the new key");
    const version = Number(kid.split(":").pop());

    for (const i of body.items) {
      const cur = current.items.find((x) => x.id === i.id)!;
      if (cur.revision !== i.baseRevision) throw stale();
      const { count } = await tx.item.updateMany({ where: { id: i.id, vaultId, revision: i.baseRevision }, data: { wrappedDek: b(i.wrappedDek), keyVersion: version, seq: await nextSeq() } });
      if (count !== 1) throw stale();
    }
    for (const v of body.versions) await tx.itemVersion.update({ where: { id: v.id }, data: { wrappedDek: b(v.wrappedDek), keyVersion: version } });
    for (const a of body.attachments) await tx.attachment.update({ where: { id: a.id }, data: { wrappedKey: b(a.wrappedKey), keyVersion: version } });
    for (const f of body.folders) {
      const cur = current.folders.find((x) => x.id === f.id)!;
      if (cur.revision !== f.baseRevision) throw stale();
      const { count } = await tx.folder.updateMany({ where: { id: f.id, vaultId, revision: f.baseRevision }, data: { nameCt: b(f.nameCt), seq: await nextSeq() } });
      if (count !== 1) throw stale();
    }
    for (const s of body.scopes) await tx.scopeKey.update({ where: { id: s.id }, data: { parentWrap: b(s.parentWrap) } });
  }
}
