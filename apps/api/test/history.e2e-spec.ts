import "reflect-metadata";
import { randomUUID } from "node:crypto";
import type { INestApplication } from "@nestjs/common";
import { hash } from "@node-rs/argon2";
import request from "supertest";
import { PrismaService } from "../src/common/prisma.service";
import { TrashService } from "../src/vault/trash.service";
import { ORIGIN, createApp, resetState, rnd } from "./helpers";

interface Session {
  userId: string;
  cookie: string[];
  csrf: string;
}

describe("item history and the recycle bin", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const http = () => request(app.getHttpServer());

  async function userSession(email: string): Promise<Session> {
    const authKey = rnd(32);
    const user = await prisma.user.create({ data: { email, status: "ACTIVE", authHash: await hash(authKey) } });
    const res = await http().post("/api/v1/auth/login").set("Origin", ORIGIN).send({ email, authKey }).expect(200);
    return { userId: user.id, cookie: res.headers["set-cookie"] as unknown as string[], csrf: res.body.csrfToken };
  }
  const as = (s: Session) => ({
    get: (p: string) => http().get(`/api/v1${p}`).set("Cookie", s.cookie),
    write: (method: "post" | "put" | "delete", p: string) =>
      http()[method](`/api/v1${p}`).set("Cookie", s.cookie).set("Origin", ORIGIN).set("x-csrf-token", s.csrf),
  });
  const newVault = async (s: Session) => {
    const id = randomUUID();
    await as(s).write("post", "/vaults").send({ id, metaCt: rnd(40), envelope: rnd(100) }).expect(201);
    return id;
  };
  const newItem = async (s: Session, vaultId: string, extra: object = {}) => {
    const body = { id: randomUUID(), type: "login", wrappedDek: rnd(60), payloadCt: rnd(120), keyVersion: 1, ...extra };
    return (await as(s).write("post", `/vaults/${vaultId}/items`).send(body).expect(201)).body as { id: string; revision: number; payloadCt: string; wrappedDek: string };
  };
  const update = async (s: Session, id: string, baseRevision: number) => {
    const body = { baseRevision, wrappedDek: rnd(60), payloadCt: rnd(120), keyVersion: 1 };
    const res = (await as(s).write("put", `/items/${id}`).send(body).expect(200)).body;
    return { ...res, sent: body } as { revision: number; payloadCt: string; wrappedDek: string; sent: typeof body };
  };
  const newFolder = async (s: Session, vaultId: string, parentId: string | null = null) => {
    const id = randomUUID();
    await as(s).write("post", `/vaults/${vaultId}/folders`).send({ id, parentId, nameCt: rnd(30) }).expect(201);
    return id;
  };

  beforeAll(async () => {
    app = await createApp();
    prisma = app.get(PrismaService);
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetState(app);
  });

  it("keeps the ciphertext that an update replaces, newest first, and caps how many it keeps", async () => {
    const alice = await userSession("alice@example.com");
    const vault = await newVault(alice);
    const first = await newItem(alice, vault);
    expect((await as(alice).get(`/items/${first.id}/versions`).expect(200)).body.versions).toHaveLength(0);

    const second = await update(alice, first.id, 1);
    await update(alice, first.id, 2);
    const { versions, max } = (await as(alice).get(`/items/${first.id}/versions`).expect(200)).body;
    expect(max).toBe(10);
    expect(versions.map((v: { revision: number }) => v.revision)).toEqual([2, 1]);
    expect(versions[1]).toMatchObject({ revision: 1, payloadCt: first.payloadCt, wrappedDek: first.wrappedDek, keyVersion: 1 });
    expect(versions[0]).toMatchObject({ revision: 2, payloadCt: second.sent.payloadCt });

    // 12 more writes: only the newest 10 versions survive
    let rev = 3;
    for (let i = 0; i < 12; i++) rev = (await update(alice, first.id, rev)).revision;
    const after = (await as(alice).get(`/items/${first.id}/versions`).expect(200)).body.versions.map((v: { revision: number }) => v.revision);
    expect(after).toHaveLength(10);
    expect(after[0]).toBe(rev - 1);
    expect(after[9]).toBe(rev - 10);
  });

  it("a stale write leaves no history behind", async () => {
    const alice = await userSession("alice@example.com");
    const vault = await newVault(alice);
    const item = await newItem(alice, vault);
    await update(alice, item.id, 1);
    await as(alice).write("put", `/items/${item.id}`).send({ baseRevision: 1, wrappedDek: rnd(60), payloadCt: rnd(120), keyVersion: 1 }).expect(409);
    expect((await as(alice).get(`/items/${item.id}/versions`).expect(200)).body.versions).toHaveLength(1);
  });

  it("history can be cleared and needs its own permission", async () => {
    const alice = await userSession("alice@example.com");
    const bob = await userSession("bob@example.com");
    const vault = await newVault(alice);
    const item = await newItem(alice, vault);
    await update(alice, item.id, 1);

    // bob is a read-only member: he can read items but not the history
    await prisma.keyEnvelope.create({ data: { vaultId: vault, userId: bob.userId, keyVersion: 1, envelope: Buffer.from(rnd(100), "base64url") } });
    for (const permission of ["vault.read", "item.read"]) {
      await prisma.grant.create({ data: { userId: bob.userId, permission, effect: "ALLOW", scopeType: "vault", scopeId: vault } });
    }
    await as(bob).get(`/items/${item.id}`).expect(200);
    await as(bob).get(`/items/${item.id}/versions`).expect(403);
    await as(bob).get(`/vaults/${vault}/trash`).expect(403);
    await prisma.grant.create({ data: { userId: bob.userId, permission: "item.history_read", effect: "ALLOW", scopeType: "vault", scopeId: vault } });
    await as(bob).get(`/items/${item.id}/versions`).expect(200);
    await as(bob).write("delete", `/items/${item.id}/versions`).expect(403); // clearing needs item.delete

    const cleared = (await as(alice).write("delete", `/items/${item.id}/versions`).expect(200)).body;
    expect(cleared.removed).toBe(1);
    expect((await as(alice).get(`/items/${item.id}/versions`).expect(200)).body.versions).toHaveLength(0);
  });

  it("one version can be deleted on its own", async () => {
    const alice = await userSession("alice@example.com");
    const vault = await newVault(alice);
    const item = await newItem(alice, vault);
    await update(alice, item.id, 1);
    await update(alice, item.id, 2);
    const versions = (await as(alice).get(`/items/${item.id}/versions`).expect(200)).body.versions as { id: string; revision: number }[];
    expect(versions).toHaveLength(2);
    await as(alice).write("delete", `/items/${item.id}/versions/${versions[0]!.id}`).expect(200);
    await as(alice).write("delete", `/items/${item.id}/versions/${versions[0]!.id}`).expect(404); // already gone
    const left = (await as(alice).get(`/items/${item.id}/versions`).expect(200)).body.versions as { id: string }[];
    expect(left.map((v) => v.id)).toEqual([versions[1]!.id]);
    expect(await prisma.auditEvent.count({ where: { action: "item.version_delete" } })).toBe(1);
  });

  it("deleting moves an item to the bin and restoring puts back the same ciphertext", async () => {
    const alice = await userSession("alice@example.com");
    const vault = await newVault(alice);
    const folder = await newFolder(alice, vault);
    const created = await newItem(alice, vault, { folderId: folder });
    const edited = await update(alice, created.id, 1); // revision 2

    const tomb = (await as(alice).write("delete", `/items/${created.id}`).send({ baseRevision: 2 }).expect(200)).body;
    expect(tomb).toMatchObject({ deleted: true, payloadCt: null, wrappedDek: null });
    await as(alice).get(`/items/${created.id}/versions`).expect(404); // not a live item any more

    const bin = (await as(alice).get(`/vaults/${vault}/trash`).expect(200)).body;
    expect(bin.retentionDays).toBe(30);
    expect(bin.items).toHaveLength(1);
    expect(bin.items[0]).toMatchObject({ id: created.id, revision: 2, folderId: folder, payloadCt: edited.sent.payloadCt, wrappedDek: edited.sent.wrappedDek });

    const back = (await as(alice).write("post", `/items/${created.id}/restore`).send({}).expect(200)).body;
    expect(back).toMatchObject({ id: created.id, deleted: false, revision: 2, folderId: folder, payloadCt: edited.sent.payloadCt, wrappedDek: edited.sent.wrappedDek });
    expect((await as(alice).get(`/vaults/${vault}/trash`).expect(200)).body.items).toHaveLength(0);
    // the history before the delete is still there, and a restored item can be edited again
    expect((await as(alice).get(`/items/${created.id}/versions`).expect(200)).body.versions).toHaveLength(1);
    await update(alice, created.id, 2);

    // the change feed shows the deletion and then the restore, so every client converges
    const feed = (await as(alice).get(`/vaults/${vault}/changes?cursor=0&limit=50`).expect(200)).body;
    expect(feed.items.find((i: { id: string }) => i.id === created.id)).toMatchObject({ deleted: false, revision: 3 });
  });

  it("restores to the vault root when the original folder is gone, or to a folder you pick", async () => {
    const alice = await userSession("alice@example.com");
    const vault = await newVault(alice);
    const folder = await newFolder(alice, vault);
    const other = await newFolder(alice, vault);
    const a = await newItem(alice, vault, { folderId: folder });
    const b = await newItem(alice, vault, { folderId: folder });
    await as(alice).write("delete", `/items/${a.id}`).send({ baseRevision: 1 }).expect(200);
    await as(alice).write("delete", `/items/${b.id}`).send({ baseRevision: 1 }).expect(200);
    await as(alice).write("delete", `/folders/${folder}`).send({ baseRevision: 1 }).expect(200); // now empty, so it goes to the bin alone

    expect((await as(alice).write("post", `/items/${a.id}/restore`).send({}).expect(200)).body.folderId).toBeNull();
    expect((await as(alice).write("post", `/items/${b.id}/restore`).send({ folderId: other }).expect(200)).body.folderId).toBe(other);
    await as(alice).write("post", `/items/${b.id}/restore`).send({}).expect(404); // not in the bin any more
    const gone = randomUUID();
    const c = await newItem(alice, vault);
    await as(alice).write("delete", `/items/${c.id}`).send({ baseRevision: 1 }).expect(200);
    await as(alice).write("post", `/items/${c.id}/restore`).send({ folderId: gone }).expect(404);
  });

  it("a folder with contents needs an explicit choice, goes to the bin as one batch, and comes back whole", async () => {
    const alice = await userSession("alice@example.com");
    const vault = await newVault(alice);
    const parent = await newFolder(alice, vault);
    const child = await newFolder(alice, vault, parent);
    const x = await newItem(alice, vault, { folderId: parent });
    const y = await newItem(alice, vault, { folderId: child });
    const outside = await newItem(alice, vault);

    const refused = await as(alice).write("delete", `/folders/${parent}`).send({ baseRevision: 1 }).expect(409);
    expect(refused.body.error.code).toBe("FOLDER_NOT_EMPTY");
    await as(alice).write("delete", `/folders/${parent}`).send({ baseRevision: 1, withContents: true }).expect(200);

    const bin = (await as(alice).get(`/vaults/${vault}/trash`).expect(200)).body;
    expect(bin.items.map((i: { id: string }) => i.id).sort()).toEqual([x.id, y.id].sort());
    expect(bin.folders.map((f: { id: string }) => f.id).sort()).toEqual([parent, child].sort());
    expect(new Set([...bin.items, ...bin.folders].map((r: { batchId: string }) => r.batchId)).size).toBe(1);
    expect(bin.folders.find((f: { id: string }) => f.id === parent)).toMatchObject({ revision: 1, nameCt: expect.any(String) });
    await as(alice).get(`/items/${outside.id}`).expect(200); // untouched

    const restored = (await as(alice).write("post", `/folders/${parent}/restore`).expect(200)).body;
    expect(restored).toEqual({ restoredItems: 2, restoredFolders: 2 });
    expect((await as(alice).get(`/vaults/${vault}/trash`).expect(200)).body).toMatchObject({ items: [], folders: [] });
    expect((await as(alice).get(`/items/${y.id}`).expect(200)).body).toMatchObject({ folderId: child, deleted: false });
  });

  it("restoring a subfolder whose parent is still in the bin puts it at the root", async () => {
    const alice = await userSession("alice@example.com");
    const vault = await newVault(alice);
    const parent = await newFolder(alice, vault);
    const child = await newFolder(alice, vault, parent);
    await as(alice).write("delete", `/folders/${parent}`).send({ baseRevision: 1, withContents: true }).expect(200);
    await as(alice).write("post", `/folders/${child}/restore`).expect(200);
    const feed = (await as(alice).get(`/vaults/${vault}/changes?cursor=0&limit=50`).expect(200)).body;
    expect(feed.folders.find((f: { id: string }) => f.id === child)).toMatchObject({ parentId: null, deleted: false });
    expect(feed.folders.find((f: { id: string }) => f.id === parent)).toMatchObject({ deleted: true });
  });

  it("restoring an item can bring back the folders above it too, and only those", async () => {
    const alice = await userSession("alice@example.com");
    const vault = await newVault(alice);
    const a = await newFolder(alice, vault);
    const b = await newFolder(alice, vault, a);
    const key = await newItem(alice, vault, { folderId: b });
    const sibling = await newItem(alice, vault, { folderId: a });
    // the key first, then its now-empty folders one by one, as people do
    await as(alice).write("delete", `/items/${key.id}`).send({ baseRevision: 1 }).expect(200);
    await as(alice).write("delete", `/items/${sibling.id}`).send({ baseRevision: 1 }).expect(200);
    await as(alice).write("delete", `/folders/${b}`).send({ baseRevision: 1 }).expect(200);
    await as(alice).write("delete", `/folders/${a}`).send({ baseRevision: 1 }).expect(200);

    expect((await as(alice).write("post", `/items/${key.id}/restore`).send({ withFolders: true, folderId: null }).expect(400)).body.error.code).toBe("VALIDATION_ERROR");
    const back = (await as(alice).write("post", `/items/${key.id}/restore`).send({ withFolders: true }).expect(200)).body;
    expect(back).toMatchObject({ folderId: b, restoredFolders: 2 });
    const feed = (await as(alice).get(`/vaults/${vault}/changes?cursor=0&limit=50`).expect(200)).body;
    expect(feed.folders.find((f: { id: string }) => f.id === b)).toMatchObject({ parentId: a, deleted: false });
    expect(feed.folders.find((f: { id: string }) => f.id === a)).toMatchObject({ deleted: false });
    // what was deleted with them stays in the bin, and goes back in place later
    expect((await as(alice).get(`/vaults/${vault}/trash`).expect(200)).body.items.map((i: { id: string }) => i.id)).toEqual([sibling.id]);
    expect((await as(alice).write("post", `/items/${sibling.id}/restore`).send({}).expect(200)).body.folderId).toBe(a);
    expect(await prisma.auditEvent.count({ where: { action: "folder.restore", detail: { path: ["with"], equals: "item" } } })).toBe(2);
    expect(await prisma.auditEvent.count({ where: { action: "item.restore", detail: { path: ["folders"], equals: 2 } } })).toBe(1);
  });

  it("a folder erased for good above: the restored folder comes back at the top level", async () => {
    const alice = await userSession("alice@example.com");
    const vault = await newVault(alice);
    const a = await newFolder(alice, vault);
    const b = await newFolder(alice, vault, a);
    const key = await newItem(alice, vault, { folderId: b });
    await as(alice).write("delete", `/items/${key.id}`).send({ baseRevision: 1 }).expect(200);
    await as(alice).write("delete", `/folders/${b}`).send({ baseRevision: 1 }).expect(200);
    await as(alice).write("delete", `/folders/${a}`).send({ baseRevision: 1 }).expect(200);
    await as(alice).write("delete", `/folders/${a}/purge`).expect(200);

    expect((await as(alice).write("post", `/items/${key.id}/restore`).send({ withFolders: true }).expect(200)).body).toMatchObject({ folderId: b, restoredFolders: 1 });
    const feed = (await as(alice).get(`/vaults/${vault}/changes?cursor=0&limit=50`).expect(200)).body;
    expect(feed.folders.find((f: { id: string }) => f.id === b)).toMatchObject({ parentId: null, deleted: false });
  });

  it("restoring a folder can bring its parents back too, so it lands where it was", async () => {
    const alice = await userSession("alice@example.com");
    const vault = await newVault(alice);
    const a = await newFolder(alice, vault);
    const b = await newFolder(alice, vault, a);
    await as(alice).write("delete", `/folders/${b}`).send({ baseRevision: 1 }).expect(200);
    await as(alice).write("delete", `/folders/${a}`).send({ baseRevision: 1 }).expect(200);
    expect((await as(alice).write("post", `/folders/${b}/restore`).send({ withFolders: true }).expect(200)).body).toEqual({ restoredItems: 0, restoredFolders: 2 });
    const feed = (await as(alice).get(`/vaults/${vault}/changes?cursor=0&limit=50`).expect(200)).body;
    expect(feed.folders.find((f: { id: string }) => f.id === b)).toMatchObject({ parentId: a, deleted: false });
  });

  it("an item shared on its own only comes back where its key still applies", async () => {
    const alice = await userSession("alice@example.com");
    const vault = await newVault(alice);
    const shared = await newFolder(alice, vault);
    const item = await newItem(alice, vault);
    const kid = (k: string) => Buffer.from(JSON.stringify({ v: 1, alg: "A256GCM", kid: k }));
    // the item has a share of its own, wrapped under the vault key; another folder is shared too
    const own = randomUUID();
    await prisma.scopeKey.create({ data: { id: own, vaultId: vault, scopeType: "ITEM", scopeId: item.id, parentWrap: kid("vk:1"), createdBy: alice.userId } });
    await prisma.scopeKey.create({ data: { id: randomUUID(), vaultId: vault, scopeType: "FOLDER", scopeId: shared, parentWrap: kid("vk:1"), createdBy: alice.userId } });
    await prisma.item.update({ where: { id: item.id }, data: { wrappedDek: kid(`sk:${own}:1`) } });
    await as(alice).write("delete", `/items/${item.id}`).send({ baseRevision: 1 }).expect(200);

    // into the shared folder its key would sit under the wrong key: refused
    expect((await as(alice).write("post", `/items/${item.id}/restore`).send({ folderId: shared }).expect(409)).body.error.code).toBe("SCOPE_MISMATCH");
    await as(alice).write("post", `/items/${item.id}/restore`).send({ folderId: null }).expect(200);
  });

  it("purging erases versions, attachments and the encrypted folder name for good", async () => {
    const alice = await userSession("alice@example.com");
    const vault = await newVault(alice);
    const folder = await newFolder(alice, vault);
    const item = await newItem(alice, vault, { folderId: folder });
    await update(alice, item.id, 1);
    await prisma.attachment.create({
      data: { id: randomUUID(), itemId: item.id, vaultId: vault, metaCt: Buffer.alloc(30, 1), wrappedKey: Buffer.alloc(40, 1), keyVersion: 1, size: 40, content: Buffer.alloc(40, 2), createdBy: alice.userId },
    });
    await as(alice).write("delete", `/folders/${folder}`).send({ baseRevision: 1, withContents: true }).expect(200);
    await as(alice).write("delete", `/items/${item.id}/purge`).expect(200); // item first
    expect(await prisma.itemVersion.count({ where: { itemId: item.id } })).toBe(0);
    expect(await prisma.attachment.count({ where: { itemId: item.id } })).toBe(0);
    await as(alice).write("delete", `/items/${item.id}/purge`).expect(404);

    await as(alice).write("delete", `/folders/${folder}/purge`).expect(200);
    expect((await prisma.folder.findUniqueOrThrow({ where: { id: folder } })).nameCt.length).toBe(0);
    expect((await as(alice).get(`/vaults/${vault}/trash`).expect(200)).body).toMatchObject({ items: [], folders: [] });
    await as(alice).write("post", `/folders/${folder}/restore`).expect(404);

    // "empty bin" removes everything that is left
    const other = await newItem(alice, vault);
    await as(alice).write("delete", `/items/${other.id}`).send({ baseRevision: 1 }).expect(200);
    expect((await as(alice).write("delete", `/vaults/${vault}/trash`).expect(200)).body.purged).toBe(1);
    expect(await prisma.itemVersion.count({ where: { vaultId: vault } })).toBe(0);
  });

  it("purging an item leaves another vault's shared folder with the same id alone", async () => {
    const alice = await userSession("alice@example.com");
    const bob = await userSession("bob@example.com");
    const vault = await newVault(alice);
    const shared = await newFolder(alice, vault);
    const kid = (k: string) => Buffer.from(JSON.stringify({ v: 1, alg: "A256GCM", kid: k }));
    const key = await prisma.scopeKey.create({ data: { id: randomUUID(), vaultId: vault, scopeType: "FOLDER", scopeId: shared, parentWrap: kid("vk:1"), createdBy: alice.userId } });
    // Creating such an item is refused now; a row from before that can still exist.
    const mine = await newVault(bob);
    await prisma.item.create({ data: { id: shared, vaultId: mine, type: "login", wrappedDek: Buffer.alloc(0), payloadCt: Buffer.alloc(0), keyVersion: 1, binned: true, deletedAt: new Date() } });
    await as(bob).write("delete", `/items/${shared}/purge`).expect(200);
    expect(await prisma.scopeKey.findUnique({ where: { id: key.id } })).not.toBeNull();
  });

  it("files of an item in the bin cannot be downloaded, and survive until purge", async () => {
    const alice = await userSession("alice@example.com");
    const vault = await newVault(alice);
    const item = await newItem(alice, vault);
    const att = await prisma.attachment.create({
      data: { id: randomUUID(), itemId: item.id, vaultId: vault, metaCt: Buffer.alloc(30, 1), wrappedKey: Buffer.alloc(40, 1), keyVersion: 1, size: 40, content: Buffer.alloc(40, 2), createdBy: alice.userId },
    });
    await as(alice).get(`/attachments/${att.id}/content`).expect(200);
    await as(alice).write("delete", `/items/${item.id}`).send({ baseRevision: 1 }).expect(200);
    await as(alice).get(`/attachments/${att.id}/content`).expect(404);
    expect((await prisma.attachment.findUniqueOrThrow({ where: { id: att.id } })).content).not.toBeNull();
    await as(alice).write("post", `/items/${item.id}/restore`).send({}).expect(200);
    await as(alice).get(`/attachments/${att.id}/content`).expect(200);
  });

  it("erases what has been in the bin longer than the retention period", async () => {
    const alice = await userSession("alice@example.com");
    const vault = await newVault(alice);
    const old = await newItem(alice, vault);
    const recent = await newItem(alice, vault);
    await as(alice).write("delete", `/items/${old.id}`).send({ baseRevision: 1 }).expect(200);
    await as(alice).write("delete", `/items/${recent.id}`).send({ baseRevision: 1 }).expect(200);
    await prisma.item.update({ where: { id: old.id }, data: { deletedAt: new Date(Date.now() - 31 * 24 * 3600 * 1000) } });

    expect(await app.get(TrashService).purgeExpired()).toBe(1);
    const bin = (await as(alice).get(`/vaults/${vault}/trash`).expect(200)).body;
    expect(bin.items.map((i: { id: string }) => i.id)).toEqual([recent.id]);
    const audit = await prisma.auditEvent.findFirst({ where: { action: "trash.auto_purge" } });
    expect(audit?.detail).toMatchObject({ items: 1, folders: 0 });
  });

  it("a non-member sees nothing of another vault's history or bin", async () => {
    const alice = await userSession("alice@example.com");
    const eve = await userSession("eve@example.com");
    const vault = await newVault(alice);
    const item = await newItem(alice, vault);
    await as(alice).write("delete", `/items/${item.id}`).send({ baseRevision: 1 }).expect(200);
    await as(eve).get(`/vaults/${vault}/trash`).expect(404);
    await as(eve).write("post", `/items/${item.id}/restore`).send({}).expect(404);
    await as(eve).write("delete", `/items/${item.id}/purge`).expect(404);
    await as(eve).write("delete", `/vaults/${vault}/trash`).expect(404);
    await as(eve).get(`/vaults/${vault}/rotation-extras`).expect(404);
  });

  describe("key rotation covers history and the bin", () => {
    const rotation = (userId: string, extra: object) => ({
      newKeyVersion: 2,
      metaCt: rnd(40),
      envelopes: [{ userId, envelope: rnd(100) }],
      items: [],
      folders: [],
      attachments: [],
      versions: [],
      ...extra,
    });

    it("refuses a rotation that skips history rows and then re-wraps them all", async () => {
      const alice = await userSession("alice@example.com");
      const vault = await newVault(alice);
      const item = await newItem(alice, vault);
      await update(alice, item.id, 1); // one UPDATE version
      const gone = await newItem(alice, vault);
      await as(alice).write("delete", `/items/${gone.id}`).send({ baseRevision: 1 }).expect(200); // one DELETE version
      const folder = await newFolder(alice, vault);
      await as(alice).write("delete", `/folders/${folder}`).send({ baseRevision: 1 }).expect(200); // binned folder

      const extras = (await as(alice).get(`/vaults/${vault}/rotation-extras`).expect(200)).body;
      expect(extras.versions).toHaveLength(2);
      expect(extras.binnedFolders).toEqual([{ id: folder, revision: 1, nameCt: expect.any(String) }]);

      const live = [{ id: item.id, baseRevision: 2, wrappedDek: rnd(60) }];
      const folders = [{ id: folder, baseRevision: 1, nameCt: rnd(30) }];
      const versions = extras.versions.map((v: { id: string }) => ({ id: v.id, wrappedDek: rnd(60) }));
      const skipped = await as(alice).write("post", `/vaults/${vault}/rotate`).send(rotation(alice.userId, { items: live, folders, versions: [] })).expect(409);
      expect(skipped.body.error.code).toBe("REVISION_CONFLICT");
      await as(alice).write("post", `/vaults/${vault}/rotate`).send(rotation(alice.userId, { items: live, folders: [], versions })).expect(409); // binned folder missing

      await as(alice).write("post", `/vaults/${vault}/rotate`).send(rotation(alice.userId, { items: live, folders, versions })).expect(200);
      const rows = await prisma.itemVersion.findMany({ where: { vaultId: vault } });
      expect(rows).toHaveLength(2);
      expect(rows.every((r) => r.keyVersion === 2)).toBe(true);
    });
  });
});
