import "reflect-metadata";
import { randomUUID } from "node:crypto";
import type { INestApplication } from "@nestjs/common";
import { hash } from "@node-rs/argon2";
import request from "supertest";
import { PrismaService } from "../src/common/prisma.service";
import { RbacService } from "../src/rbac/rbac.service";
import { ORIGIN, createApp, fp, resetState, rnd } from "./helpers";

interface Session {
  userId: string;
  cookie: string[];
  csrf: string;
  fingerprint: string;
}

/** Looks like a stored ciphertext to the server: a JSON header naming the key it was made with. */
const sealed = (kid: string) => Buffer.from(JSON.stringify({ v: 1, alg: "A256GCM", kid, iv: rnd(12), ct: rnd(48) })).toString("base64url");
const noRewrap = { items: [], versions: [], attachments: [], folders: [], scopes: [] };

/**
 * Vault, item and sharing flows, cell by cell: who acts (owner, manager, editor, viewer, someone a folder or item was
 * shared with, the organization's owner) against what state the target is in (live, in the bin, erased, another vault,
 * a replaced key). Each test is one row of that table that no other spec covers.
 */
describe("vault, item and sharing flows", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let orgId: string;
  const http = () => request(app.getHttpServer());

  async function userSession(email: string, isOwner = false): Promise<Session> {
    const authKey = rnd(32);
    const publicKey = rnd(65);
    const fingerprint = fp(publicKey);
    const user = await prisma.user.create({
      data: { email, status: "ACTIVE", authHash: await hash(authKey), publicKey: Buffer.from(publicKey, "base64url"), publicKeyFingerprint: fingerprint },
    });
    await prisma.membership.create({ data: { orgId, userId: user.id, isOwner } });
    const res = await http().post("/api/v1/auth/login").set("Origin", ORIGIN).send({ email, authKey }).expect(200);
    return { userId: user.id, cookie: res.headers["set-cookie"] as unknown as string[], csrf: res.body.csrfToken, fingerprint };
  }
  const as = (s: Session) => ({
    get: (p: string) => http().get(`/api/v1${p}`).set("Cookie", s.cookie),
    write: (method: "post" | "put" | "patch" | "delete", p: string) =>
      http()[method](`/api/v1${p}`).set("Cookie", s.cookie).set("Origin", ORIGIN).set("x-csrf-token", s.csrf),
  });
  const newVault = async (s: Session) => {
    const id = randomUUID();
    await as(s).write("post", "/vaults").send({ id, metaCt: rnd(40), envelope: rnd(100) }).expect(201);
    return id;
  };
  const share = async (vault: string, to: Session, permissions: string[]) => {
    await prisma.keyEnvelope.create({ data: { vaultId: vault, userId: to.userId, keyVersion: 1, envelope: Buffer.from(rnd(100), "base64url") } });
    for (const permission of permissions) await prisma.grant.create({ data: { userId: to.userId, permission, effect: "ALLOW", scopeType: "vault", scopeId: vault } });
  };
  const newItem = async (s: Session, vault: string, folderId: string | null = null, kid = "vk:1") =>
    (await as(s).write("post", `/vaults/${vault}/items`).send({ id: randomUUID(), type: "login", folderId, wrappedDek: sealed(kid), payloadCt: rnd(120), keyVersion: Number(kid.split(":").pop()) }).expect(201)).body as { id: string; revision: number };
  const newFolder = async (s: Session, vault: string, parentId: string | null = null) => {
    const id = randomUUID();
    await as(s).write("post", `/vaults/${vault}/folders`).send({ id, parentId, nameCt: sealed("vk:1") }).expect(201);
    return id;
  };
  /** Shares a folder or item through the real endpoints, re-wrapping what the server says the new key governs. */
  const shareScope = async (by: Session, vault: string, scopeType: "FOLDER" | "ITEM", scopeId: string, to: Session, level: "read" | "edit") => {
    const g = (await as(by).get(`/vaults/${vault}/governed?scopeType=${scopeType}&scopeId=${scopeId}`).expect(200)).body;
    const id = randomUUID();
    const kid = `sk:${id}:1`;
    const res = await as(by)
      .write("post", `/vaults/${vault}/scopes`)
      .send({
        id,
        scopeType,
        scopeId,
        parentWrap: sealed(g.parentKid),
        rewrap: {
          items: g.items.map((i: { id: string; revision: number }) => ({ id: i.id, baseRevision: i.revision, wrappedDek: sealed(kid) })),
          versions: g.versions.map((v: { id: string }) => ({ id: v.id, wrappedDek: sealed(kid) })),
          attachments: g.attachments.map((a: { id: string }) => ({ id: a.id, wrappedKey: sealed(kid) })),
          folders: g.folders.map((f: { id: string; revision: number }) => ({ id: f.id, baseRevision: f.revision, nameCt: sealed(kid) })),
          scopes: g.scopes.map((s: { id: string }) => ({ id: s.id, parentWrap: sealed(kid) })),
        },
        templates: [],
        recipients: [{ userId: to.userId, envelope: rnd(100), publicKeyFingerprint: to.fingerprint, level }],
      });
    return { id, kid, res };
  };
  const code = (res: { body: { error?: { code?: string } } }) => res.body.error?.code;

  beforeAll(async () => {
    app = await createApp();
    prisma = app.get(PrismaService);
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetState(app);
    orgId = (await prisma.organization.create({ data: { nameCt: Buffer.from(rnd(30), "base64url") } })).id;
    await app.get(RbacService).ensureOrgRoles(orgId);
  });

  // ---- items × key version ----

  it("after the vault key is replaced, items and folders sealed under the old key are refused", async () => {
    const alice = await userSession("alice@example.com");
    const vault = await newVault(alice);
    const old = await newItem(alice, vault);
    // the key was replaced (as a rotation leaves it): only version 2 is sealed to anyone now
    await prisma.keyEnvelope.updateMany({ where: { vaultId: vault }, data: { keyVersion: 2 } });

    const body = (kid: string, keyVersion: number) => ({ id: randomUUID(), type: "login", folderId: null, wrappedDek: sealed(kid), payloadCt: rnd(120), keyVersion });
    expect(code(await as(alice).write("post", `/vaults/${vault}/items`).send(body("vk:1", 1)).expect(409))).toBe("KEY_VERSION_STALE");
    expect(code(await as(alice).write("post", `/vaults/${vault}/items`).send(body("vk:1", 2)).expect(409))).toBe("KEY_VERSION_STALE");
    await as(alice).write("post", `/vaults/${vault}/items`).send(body("vk:2", 2)).expect(201);

    const edit = (kid: string, keyVersion: number) => ({ baseRevision: old.revision, wrappedDek: sealed(kid), payloadCt: rnd(120), keyVersion });
    expect(code(await as(alice).write("put", `/items/${old.id}`).send(edit("vk:1", 1)).expect(409))).toBe("KEY_VERSION_STALE");
    await as(alice).write("put", `/items/${old.id}`).send(edit("vk:2", 2)).expect(200);
    expect(await prisma.itemVersion.count({ where: { itemId: old.id } })).toBe(1); // the refused write left no history

    expect(code(await as(alice).write("post", `/vaults/${vault}/folders`).send({ id: randomUUID(), parentId: null, nameCt: sealed("vk:1") }).expect(409))).toBe("KEY_VERSION_STALE");
    await as(alice).write("post", `/vaults/${vault}/folders`).send({ id: randomUUID(), parentId: null, nameCt: sealed("vk:2") }).expect(201);
  });

  // ---- items × bin state ----

  it("an item in the bin cannot be edited, moved, re-keyed, given files, shared or deleted again", async () => {
    const alice = await userSession("alice@example.com");
    const vault = await newVault(alice);
    const other = await newVault(alice);
    const item = await newItem(alice, vault);
    await as(alice).write("delete", `/items/${item.id}`).send({ baseRevision: 1 }).expect(200);

    await as(alice).write("put", `/items/${item.id}`).send({ baseRevision: 1, wrappedDek: sealed("vk:1"), payloadCt: rnd(120), keyVersion: 1 }).expect(404);
    await as(alice)
      .write("post", `/items/${item.id}/relocate`)
      .send({ baseRevision: 1, vaultId: other, keyVersion: 1, wrappedDek: sealed("vk:1"), versions: [], attachments: [] })
      .expect(404);
    await as(alice).get(`/items/${item.id}/keys`).expect(404);
    await as(alice).get(`/items/${item.id}/versions`).expect(404);
    await as(alice).write("post", `/items/${item.id}/attachments`).send({ id: randomUUID(), metaCt: rnd(40), wrappedKey: sealed("vk:1"), keyVersion: 1, size: 100 }).expect(404);
    await as(alice).get(`/vaults/${vault}/governed?scopeType=ITEM&scopeId=${item.id}`).expect(404);
    await as(alice).write("delete", `/items/${item.id}`).send({ baseRevision: 1 }).expect(404);
  });

  it("a live item cannot be purged or restored; an erased one cannot come back or be edited", async () => {
    const alice = await userSession("alice@example.com");
    const vault = await newVault(alice);
    const live = await newItem(alice, vault);
    await as(alice).write("delete", `/items/${live.id}/purge`).expect(404);
    await as(alice).write("post", `/items/${live.id}/restore`).send({}).expect(404);

    const gone = await newItem(alice, vault);
    await as(alice).write("delete", `/items/${gone.id}`).send({ baseRevision: 1 }).expect(200);
    await as(alice).write("delete", `/items/${gone.id}/purge`).expect(200);
    await as(alice).write("delete", `/items/${gone.id}/purge`).expect(404);
    await as(alice).write("post", `/items/${gone.id}/restore`).send({}).expect(404);
    await as(alice).write("put", `/items/${gone.id}`).send({ baseRevision: 1, wrappedDek: sealed("vk:1"), payloadCt: rnd(120), keyVersion: 1 }).expect(404);
    expect(await prisma.itemVersion.count({ where: { itemId: gone.id } })).toBe(0);
  });

  // ---- items and folders × destination state ----

  it("nothing goes into a folder in the bin or a folder of another vault", async () => {
    const alice = await userSession("alice@example.com");
    const vault = await newVault(alice);
    const other = await newVault(alice);
    const binned = await newFolder(alice, vault);
    const foreign = await newFolder(alice, other);
    const live = await newFolder(alice, vault);
    await as(alice).write("delete", `/folders/${binned}`).send({ baseRevision: 1 }).expect(200);
    const item = await newItem(alice, vault);
    const trashed = await newItem(alice, vault);
    await as(alice).write("delete", `/items/${trashed.id}`).send({ baseRevision: 1 }).expect(200);

    for (const target of [binned, foreign]) {
      const create = await as(alice).write("post", `/vaults/${vault}/items`).send({ id: randomUUID(), type: "login", folderId: target, wrappedDek: sealed("vk:1"), payloadCt: rnd(120), keyVersion: 1 });
      expect([create.status, code(create)]).toEqual([404, "FOLDER_NOT_FOUND"]);
      const move = await as(alice).write("put", `/items/${item.id}`).send({ baseRevision: 1, folderId: target, wrappedDek: sealed("vk:1"), payloadCt: rnd(120), keyVersion: 1 });
      expect([move.status, code(move)]).toEqual([404, "FOLDER_NOT_FOUND"]);
      const sub = await as(alice).write("post", `/vaults/${vault}/folders`).send({ id: randomUUID(), parentId: target, nameCt: sealed("vk:1") });
      expect([sub.status, code(sub)]).toEqual([404, "FOLDER_NOT_FOUND"]);
      const refile = await as(alice).write("put", `/folders/${live}`).send({ baseRevision: 1, parentId: target, nameCt: sealed("vk:1") });
      expect([refile.status, code(refile)]).toEqual([404, "FOLDER_NOT_FOUND"]);
      const restore = await as(alice).write("post", `/items/${trashed.id}/restore`).send({ folderId: target });
      expect([restore.status, code(restore)]).toEqual([404, "FOLDER_NOT_FOUND"]);
    }
    // still in the bin, untouched
    expect(await prisma.item.findUniqueOrThrow({ where: { id: trashed.id } })).toMatchObject({ binned: true });
  });

  // ---- bin × actor ----

  it("a viewer, and an editor without bin rights, cannot look into, restore from, purge or empty the bin", async () => {
    const alice = await userSession("alice@example.com");
    const bob = await userSession("bob@example.com");
    const carol = await userSession("carol@example.com");
    const vault = await newVault(alice);
    await share(vault, bob, ["vault.read", "item.read"]);
    await share(vault, carol, ["vault.read", "item.read", "item.create", "item.update", "item.delete"]);
    const item = await newItem(alice, vault);

    await as(bob).write("delete", `/items/${item.id}`).send({ baseRevision: 1 }).expect(403);
    await as(carol).write("delete", `/items/${item.id}`).send({ baseRevision: 1 }).expect(200);
    for (const who of [bob, carol]) {
      await as(who).get(`/vaults/${vault}/trash`).expect(403);
      await as(who).write("post", `/items/${item.id}/restore`).send({}).expect(403);
      await as(who).write("delete", `/items/${item.id}/purge`).expect(403);
      await as(who).write("delete", `/vaults/${vault}/trash`).expect(403);
    }
    expect(await prisma.item.findUniqueOrThrow({ where: { id: item.id } })).toMatchObject({ binned: true });
    await as(alice).write("post", `/items/${item.id}/restore`).send({}).expect(200);
  });

  // ---- shared item / folder recipients ----

  it("someone given one item to edit can change it but not file it elsewhere in the owner's vault", async () => {
    const alice = await userSession("alice@example.com");
    const bob = await userSession("bob@example.com");
    const vault = await newVault(alice);
    const folder = await newFolder(alice, vault);
    const item = await newItem(alice, vault);
    const { kid, res } = await shareScope(alice, vault, "ITEM", item.id, bob, "edit");
    expect(res.status).toBe(201);

    const edit = (extra: object) => ({ baseRevision: 1, wrappedDek: sealed(kid), payloadCt: rnd(120), keyVersion: 1, ...extra });
    await as(bob).write("put", `/items/${item.id}`).send(edit({ folderId: folder })).expect(404);
    expect((await prisma.item.findUniqueOrThrow({ where: { id: item.id } })).folderId).toBeNull();
    await as(bob).write("put", `/items/${item.id}`).send(edit({})).expect(200);
  });

  it("someone a folder was shared with cannot share it on, change who has it, replace its key or end it", async () => {
    const alice = await userSession("alice@example.com");
    const bob = await userSession("bob@example.com");
    const carol = await userSession("carol@example.com");
    const vault = await newVault(alice);
    const folder = await newFolder(alice, vault);
    await newItem(alice, vault, folder);
    const { id, res } = await shareScope(alice, vault, "FOLDER", folder, bob, "edit");
    expect(res.status).toBe(201);

    await as(bob).get(`/vaults/${vault}/governed?scopeType=FOLDER&scopeId=${folder}`).expect(403);
    await as(bob).write("post", `/scopes/${id}/members`).send({ userId: carol.userId, envelope: rnd(100), publicKeyFingerprint: carol.fingerprint, level: "read" }).expect(403);
    await as(bob).write("patch", `/scopes/${id}/members/${bob.userId}`).send({ level: "edit", expiresAt: null }).expect(403);
    await as(bob).write("post", `/scopes/${id}/rotate`).send({ newKeyVersion: 2, parentWrap: sealed("vk:1"), envelopes: [], rewrap: noRewrap, templates: [] }).expect(403);
    await as(bob).write("delete", `/scopes/${id}/members/${bob.userId}`).expect(403);
    await as(bob).write("delete", `/scopes/${id}`).send({ rewrap: noRewrap }).expect(403);
    await as(bob).write("delete", `/folders/${folder}`).send({ baseRevision: 1, withContents: true }).expect(403);
    await as(bob).write("put", `/folders/${folder}`).send({ baseRevision: 1, nameCt: sealed(`sk:${id}:1`) }).expect(403);
    expect(await prisma.scopeEnvelope.count({ where: { scopeKeyId: id } })).toBe(1);
  });

  it("a vault member shares a folder only at a level they hold there", async () => {
    const alice = await userSession("alice@example.com");
    const dave = await userSession("dave@example.com");
    const carol = await userSession("carol@example.com");
    const vault = await newVault(alice);
    await share(vault, dave, ["vault.read", "item.read", "folder.read", "sharing.create"]);
    const folder = await newFolder(alice, vault);
    expect((await shareScope(dave, vault, "FOLDER", folder, carol, "edit")).res.status).toBe(403);
    expect((await shareScope(dave, vault, "FOLDER", folder, carol, "read")).res.status).toBe(201);
  });

  // ---- vault members ----

  it("a manager can leave and remove others, never the owner; a viewer removes nobody", async () => {
    const alice = await userSession("alice@example.com");
    const bob = await userSession("bob@example.com");
    const carol = await userSession("carol@example.com");
    const vault = await newVault(alice);
    await share(vault, bob, ["vault.read", "item.read", "sharing.read", "sharing.revoke"]);
    await share(vault, carol, ["vault.read", "item.read"]);

    await as(carol).write("delete", `/vaults/${vault}/members/${bob.userId}`).expect(403);
    expect(code(await as(bob).write("delete", `/vaults/${vault}/members/${alice.userId}`).expect(400))).toBe("CANNOT_REMOVE_OWNER");
    await as(bob).write("delete", `/vaults/${vault}/members/${randomUUID()}`).expect(404); // not a member
    await as(bob).write("delete", `/vaults/${vault}/members/${bob.userId}`).expect(200); // leaving
    await as(bob).get(`/vaults/${vault}/changes`).expect(404);
    expect(await prisma.grant.count({ where: { userId: bob.userId, scopeId: vault } })).toBe(0);
    await as(alice).get(`/vaults/${vault}/changes`).expect(200);
  });

  it("a sharing rule stops working once its creator loses the vault; they can still delete it", async () => {
    const alice = await userSession("alice@example.com");
    const bob = await userSession("bob@example.com");
    const carol = await userSession("carol@example.com");
    const vault = await newVault(alice);
    await share(vault, bob, ["vault.read", "item.read", "sharing.create"]);
    const item = await newItem(alice, vault);
    const rule = { id: randomUUID(), vaultId: vault, ruleCt: rnd(80), recipients: [{ userId: carol.userId, level: "read" }] };
    await as(bob).write("post", "/share-rules").send(rule).expect(201);
    await as(bob).write("post", `/share-rules/${rule.id}/sync`).send({ added: [item.id], removed: [] }).expect(200);

    await as(alice).write("delete", `/vaults/${vault}/members/${bob.userId}`).expect(200);
    await as(bob).write("post", `/share-rules/${rule.id}/sync`).send({ added: [item.id], removed: [] }).expect(404);
    await as(bob).write("put", `/share-rules/${rule.id}`).send({ baseRevision: 1, ruleCt: rnd(80), recipients: rule.recipients }).expect(404);
    await as(bob).write("delete", `/share-rules/${rule.id}`).expect(204);
  });

  it("template libraries take no items, by moving either, and no sharing rules", async () => {
    const alice = await userSession("alice@example.com");
    const bob = await userSession("bob@example.com");
    const vault = await newVault(alice);
    const lib = randomUUID();
    await as(alice).write("post", "/vaults").send({ id: lib, metaCt: rnd(40), envelope: rnd(100), library: "personal" }).expect(201);
    const item = await newItem(alice, vault);
    const moved = await as(alice)
      .write("post", `/items/${item.id}/relocate`)
      .send({ baseRevision: 1, vaultId: lib, keyVersion: 1, wrappedDek: sealed("vk:1"), versions: [], attachments: [] })
      .expect(409);
    expect(code(moved)).toBe("VAULT_KIND");
    await as(alice).write("post", "/share-rules").send({ id: randomUUID(), vaultId: lib, ruleCt: rnd(80), recipients: [{ userId: bob.userId, level: "read" }] }).expect(404);
  });

  // ---- organization owner × a member's private vault ----

  it("the organization's owner cannot rename, share, empty, write to or report transfers on a member's vault", async () => {
    const owner = await userSession("owner@example.com", true);
    const bob = await userSession("bob@example.com");
    const vault = await newVault(bob);
    const item = await newItem(bob, vault);
    await as(owner).write("put", `/vaults/${vault}/meta`).send({ keyVersion: 1, metaCt: rnd(60) }).expect(404);
    await as(owner).get(`/vaults/${vault}/members`).expect(404);
    await as(owner).get(`/vaults/${vault}/scopes`).expect(404);
    await as(owner).write("delete", `/vaults/${vault}/trash`).expect(404);
    await as(owner).write("post", `/vaults/${vault}/items`).send({ id: randomUUID(), type: "login", folderId: null, wrappedDek: sealed("vk:1"), payloadCt: rnd(120), keyVersion: 1 }).expect(404);
    await as(owner).write("post", `/vaults/${vault}/transfers`).send({ kind: "export_encrypted", count: 1 }).expect(404);
    await as(owner).get(`/items/${item.id}/versions`).expect(404);
    await as(owner).write("post", "/share-rules").send({ id: randomUUID(), vaultId: vault, ruleCt: rnd(80), recipients: [{ userId: bob.userId, level: "read" }] }).expect(404);
  });

  // ---- product decisions, recorded ----

  it.skip("an edit-level folder recipient cannot replace the template copy other recipients read (product decision: copies are re-put on every save, so a refusal needs a client change)", () => undefined);
  it.skip("removing someone from a vault also ends their folder and item shares in it (product decision: today their grants go but the share envelope stays)", () => undefined);
});
