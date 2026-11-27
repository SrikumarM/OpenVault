import "reflect-metadata";
import { randomUUID } from "node:crypto";
import type { INestApplication } from "@nestjs/common";
import {
  createAccount,
  createVault,
  decryptItem,
  deriveLoginAuthKey,
  encryptItem,
  fromB64u,
  openVault,
  rotateVaultKey,
  sealOrgName,
  sealVaultKeyFor,
  toB64u,
  type CreatedAccount,
  type OpenedVault,
} from "@pm/crypto";
import request from "supertest";
import { PrismaService } from "../src/common/prisma.service";
import { ORIGIN, SETUP, createApp, resetState } from "./helpers";

interface Person {
  email: string;
  account: CreatedAccount;
  cookie: string[];
  csrf: string;
  id: string;
}

/** Real client crypto for two users who share a vault, against the real API. */
describe("sharing and key rotation", () => {
  let app: INestApplication;
  const http = () => request(app.getHttpServer());
  const post = (p: string) => http().post(`/api/v1${p}`).set("Origin", ORIGIN).set(SETUP);
  const as = (u: Person) => ({
    get: (p: string) => http().get(`/api/v1${p}`).set("Cookie", u.cookie),
    send: (m: "post" | "put" | "delete", p: string) =>
      http()[m](`/api/v1${p}`).set("Cookie", u.cookie).set("Origin", ORIGIN).set("x-csrf-token", u.csrf),
  });

  async function signIn(email: string, password: string, account: CreatedAccount): Promise<Person> {
    const pre = (await post("/auth/prelogin").send({ email }).expect(200)).body;
    const authKey = await deriveLoginAuthKey(password, pre.kdfSalt, pre.kdfParams);
    const res = await post("/auth/login").send({ email, authKey }).expect(200);
    return { email, account, cookie: res.headers["set-cookie"] as unknown as string[], csrf: res.body.csrfToken, id: res.body.user.id };
  }

  async function makeOwner(): Promise<Person> {
    const password = "owner password 123";
    const account = await createAccount(password);
    const orgNameCt = await sealOrgName(account.unlocked.accountKey, "Home");
    await post("/setup").send({ email: "owner@example.com", orgNameCt, ...account.material }).expect(201);
    return signIn("owner@example.com", password, account);
  }

  async function makeUser(owner: Person, email: string): Promise<Person> {
    const password = `${email} password 123`;
    const invite = (await as(owner).send("post", "/invitations").send({ email }).expect(201)).body.inviteToken;
    const account = await createAccount(password);
    await post("/auth/register").send({ email, token: invite, ...account.material }).expect(201);
    return signIn(email, password, account);
  }

  async function share(owner: Person, vault: OpenedVault, target: Person, permissions: string[], extra: object = {}) {
    const found = (await as(owner).get(`/users/lookup?email=${encodeURIComponent(target.email)}`).expect(200)).body;
    const envelope = await sealVaultKeyFor(vault.id, 1, vault.keys.get(1)!, fromB64u(found.publicKey));
    return as(owner)
      .send("post", `/vaults/${vault.id}/members`)
      .send({ userId: found.userId, keyVersion: 1, envelope, publicKeyFingerprint: found.publicKeyFingerprint, permissions, ...extra });
  }

  async function load(u: Person, vaultId: string): Promise<OpenedVault> {
    const { vaults } = (await as(u).get("/vaults").expect(200)).body;
    const v = vaults.find((x: { id: string }) => x.id === vaultId);
    return openVault(u.account.unlocked.privateKey, u.account.unlocked.publicKey, v);
  }

  async function ownerWithSharedVault() {
    const owner = await makeOwner();
    const bob = await makeUser(owner, "bob@example.com");
    const id = randomUUID();
    const created = await createVault(id, owner.account.unlocked.publicKey, { name: "Team" });
    await as(owner).send("post", "/vaults").send(created.request).expect(201);
    const vault = await load(owner, id);
    const itemId = randomUUID();
    const enc = await encryptItem(vault.keys.get(1)!, 1, itemId, 1, { title: "Router", password: "s3cret-UNIQUE" });
    await as(owner).send("post", `/vaults/${id}/items`).send({ id: itemId, type: "login", folderId: null, ...enc }).expect(201);
    return { owner, bob, vault, itemId };
  }

  beforeAll(async () => {
    app = await createApp();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetState(app);
  });

  it("a shared member can decrypt; a stranger cannot even see the vault", async () => {
    const { owner, bob, vault, itemId } = await ownerWithSharedVault();

    // before sharing: Bob has no access (404, existence hidden)
    await as(bob).get(`/vaults/${vault.id}/changes`).expect(404);

    await share(owner, vault, bob, ["vault.read", "item.read"]).then((r) => expect(r.status).toBe(201));
    const opened = await load(bob, vault.id);
    expect(opened.meta.name).toBe("Team");

    const changes = (await as(bob).get(`/vaults/${vault.id}/changes`).expect(200)).body;
    const item = changes.items.find((i: { id: string }) => i.id === itemId);
    expect(await decryptItem(opened.keys, item)).toEqual({ title: "Router", password: "s3cret-UNIQUE" });

    // read-only: Bob cannot write
    const enc = await encryptItem(opened.keys.get(1)!, 1, randomUUID(), 1, { x: 1 });
    await as(bob).send("post", `/vaults/${vault.id}/items`).send({ id: randomUUID(), type: "login", folderId: null, ...enc }).expect(403);
  }, 120_000);

  it("rejects over-sharing, bad permissions, key swaps, duplicates and expired shares", async () => {
    const { owner, bob, vault } = await ownerWithSharedVault();
    const carol = await makeUser(owner, "carol@example.com");

    expect((await share(owner, vault, bob, ["organization.manage"])).status).toBe(400); // not a vault permission
    expect((await share(owner, vault, bob, ["vault.read"], { expiresAt: "2020-01-01T00:00:00.000Z" })).status).toBe(400);
    expect((await share(owner, vault, bob, ["vault.read"], { publicKeyFingerprint: toB64u(new Uint8Array(24)) })).status).toBe(409); // KEY_CHANGED
    expect((await share(owner, vault, bob, ["vault.read", "item.read"])).status).toBe(201);
    expect((await share(owner, vault, bob, ["vault.read"])).status).toBe(409); // already a member

    // Bob has no sharing permission, so he cannot pass the vault on
    expect((await share(bob, await load(bob, vault.id), carol, ["vault.read"])).status).toBe(403);
  }, 120_000);

  it("stops listing a shared vault, with its key and name, once the share expires", async () => {
    const { owner, bob, vault } = await ownerWithSharedVault();
    const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
    await share(owner, vault, bob, ["vault.read", "item.read"], { expiresAt }).then((r) => expect(r.status).toBe(201));
    expect((await as(bob).get("/vaults").expect(200)).body.vaults.map((v: { id: string }) => v.id)).toContain(vault.id);

    await app.get(PrismaService).grant.updateMany({ where: { userId: bob.id, scopeType: "vault", scopeId: vault.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect((await as(bob).get("/vaults").expect(200)).body.vaults.map((v: { id: string }) => v.id)).not.toContain(vault.id);
    await as(bob).get(`/vaults/${vault.id}/changes`).expect(403);
    expect((await as(owner).get("/vaults").expect(200)).body.vaults.map((v: { id: string }) => v.id)).toContain(vault.id);
  }, 120_000);

  it("lookup is limited to colleagues and does not reveal unknown addresses differently", async () => {
    const { owner } = await ownerWithSharedVault();
    await as(owner).get("/users/lookup?email=nobody@example.com").expect(404);
    await http().get("/api/v1/users/lookup?email=bob@example.com").expect(401);
  }, 120_000);

  it("revokes access at once and rotates the vault key so the removed member cannot read new data", async () => {
    const { owner, bob, vault, itemId } = await ownerWithSharedVault();
    await share(owner, vault, bob, ["vault.read", "item.read"]).then((r) => expect(r.status).toBe(201));
    const bobVault = await load(bob, vault.id);
    const oldKey = bobVault.keys.get(1)!;

    const removed = await as(owner).send("delete", `/vaults/${vault.id}/members/${bob.id}`).expect(200);
    expect(removed.body.rotationRequired).toBe(true);
    await as(bob).get(`/vaults/${vault.id}/changes`).expect(404);
    await as(owner).send("delete", `/vaults/${vault.id}/members/${owner.id}`).expect(400); // owner stays

    // Rotate
    const changes = (await as(owner).get(`/vaults/${vault.id}/changes`).expect(200)).body;
    const { vaultKey, request: body } = await rotateVaultKey({
      vaultId: vault.id,
      meta: vault.meta,
      keys: vault.keys,
      items: changes.items.filter((i: { deleted: boolean }) => !i.deleted),
      folders: changes.folders.filter((f: { deleted: boolean }) => !f.deleted),
      members: [{ userId: owner.id, publicKey: owner.account.unlocked.publicKey }],
      newKeyVersion: 2,
    });
    // incomplete coverage is refused
    await as(owner).send("post", `/vaults/${vault.id}/rotate`).send({ ...body, envelopes: [] }).expect(400);
    await as(owner).send("post", `/vaults/${vault.id}/rotate`).send({ ...body, newKeyVersion: 5 }).expect(409);
    await as(owner).send("post", `/vaults/${vault.id}/rotate`).send(body).expect(200);

    // Owner still reads everything with the new key; the old key no longer opens the item wrapper.
    const reopened = await load(owner, vault.id);
    expect([...reopened.keys.keys()]).toEqual([2]);
    expect(Buffer.from(reopened.keys.get(2)!).equals(Buffer.from(vaultKey))).toBe(true);
    const after = (await as(owner).get(`/vaults/${vault.id}/changes?cursor=0&limit=100`).expect(200)).body;
    const item = after.items.find((i: { id: string }) => i.id === itemId);
    expect(item.keyVersion).toBe(2);
    expect(await decryptItem(reopened.keys, item)).toEqual({ title: "Router", password: "s3cret-UNIQUE" });
    await expect(decryptItem(new Map([[1, oldKey]]), { ...item, keyVersion: 1 })).rejects.toThrow();

    // New writes are encrypted under the new key; Bob's old key cannot open them.
    const nid = randomUUID();
    const enc = await encryptItem(reopened.keys.get(2)!, 2, nid, 1, { title: "New", password: "after-rotation" });
    await as(owner).send("post", `/vaults/${vault.id}/items`).send({ id: nid, type: "login", folderId: null, ...enc }).expect(201);
    await expect(decryptItem(new Map([[1, oldKey]]), { id: nid, revision: 1, ...enc })).rejects.toThrow();
  }, 120_000);

  it("refuses rotation when an item changed in the meantime", async () => {
    const { owner, vault, itemId } = await ownerWithSharedVault();
    const changes = (await as(owner).get(`/vaults/${vault.id}/changes`).expect(200)).body;
    const { request: body } = await rotateVaultKey({
      vaultId: vault.id,
      meta: vault.meta,
      keys: vault.keys,
      items: changes.items,
      folders: [],
      members: [{ userId: owner.id, publicKey: owner.account.unlocked.publicKey }],
      newKeyVersion: 2,
    });
    const enc = await encryptItem(vault.keys.get(1)!, 1, itemId, 2, { title: "Edited" });
    await as(owner).send("put", `/items/${itemId}`).send({ baseRevision: 1, ...enc }).expect(200);
    const res = await as(owner).send("post", `/vaults/${vault.id}/rotate`).send(body).expect(409);
    expect(res.body.error.code).toBe("REVISION_CONFLICT");
  }, 120_000);

  it("stores a share for someone without an account as a pending invitation and finishes it after activation", async () => {
    const { owner, vault } = await ownerWithSharedVault();
    await as(owner).send("post", `/vaults/${vault.id}/pending-shares`).send({ email: "dave@example.com", permissions: ["vault.read", "item.read"] }).expect(201);
    let pending = (await as(owner).get(`/vaults/${vault.id}/pending-shares`).expect(200)).body.pending;
    expect(pending).toEqual([expect.objectContaining({ email: "dave@example.com", ready: false })]);

    const dave = await makeUser(owner, "dave@example.com");
    pending = (await as(owner).get(`/vaults/${vault.id}/pending-shares`).expect(200)).body.pending;
    expect(pending[0].ready).toBe(true);
    await as(dave).get(`/vaults/${vault.id}/changes`).expect(404); // no data until the envelope exists

    await share(owner, vault, dave, pending[0].permissions).then((r) => expect(r.status).toBe(201));
    expect((await as(owner).get(`/vaults/${vault.id}/pending-shares`)).body.pending).toEqual([]);
    expect((await load(dave, vault.id)).meta.name).toBe("Team");
  }, 120_000);
});


describe("import/export reporting", () => {
  let app: INestApplication;
  const http = () => request(app.getHttpServer());
  beforeAll(async () => {
    app = await createApp();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetState(app);
  });

  it("audits transfers, and needs a fresh password check for plaintext export", async () => {
    const password = "owner password 123";
    const account = await createAccount(password);
    const orgNameCt = await sealOrgName(account.unlocked.accountKey, "Home");
    await http().post("/api/v1/setup").set("Origin", ORIGIN).set(SETUP).send({ email: "o@example.com", orgNameCt, ...account.material }).expect(201);
    const pre = (await http().post("/api/v1/auth/prelogin").set("Origin", ORIGIN).send({ email: "o@example.com" })).body;
    const authKey = await deriveLoginAuthKey(password, pre.kdfSalt, pre.kdfParams);
    const login = await http().post("/api/v1/auth/login").set("Origin", ORIGIN).send({ email: "o@example.com", authKey }).expect(200);
    const send = (p: string) => http().post(`/api/v1${p}`).set("Cookie", login.headers["set-cookie"] as unknown as string[]).set("Origin", ORIGIN).set("x-csrf-token", login.body.csrfToken);

    const id = randomUUID();
    const created = await createVault(id, account.unlocked.publicKey, { name: "P" });
    await send("/vaults").send(created.request).expect(201);

    await send(`/vaults/${id}/transfers`).send({ kind: "export_encrypted", count: 3 }).expect(204);
    await send(`/vaults/${id}/transfers`).send({ kind: "import", count: 5 }).expect(204);
    expect((await send(`/vaults/${id}/transfers`).send({ kind: "export_plaintext", count: 3 })).body.error.code).toBe("STEP_UP_REQUIRED");
    await send("/auth/step-up").send({ authKey }).expect(204);
    await send(`/vaults/${id}/transfers`).send({ kind: "export_plaintext", count: 3 }).expect(204);
    await send(`/vaults/${randomUUID()}/transfers`).send({ kind: "import", count: 1 }).expect(404);
  }, 60_000);
});
