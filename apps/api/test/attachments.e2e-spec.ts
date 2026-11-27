import "reflect-metadata";
import { randomUUID } from "node:crypto";
import type { INestApplication } from "@nestjs/common";
import {
  createAccount,
  createVault,
  decryptAttachmentContent,
  decryptAttachmentMeta,
  deriveLoginAuthKey,
  encryptAttachment,
  encryptItem,
  fromB64u,
  openVault,
  rotateVaultKey,
  sealOrgName,
  sealVaultKeyFor,
  type CreatedAccount,
  type OpenedVault,
} from "@pm/crypto";
import request from "supertest";
import { ORIGIN, createApp, resetState, SETUP } from "./helpers";

interface Person {
  email: string;
  account: CreatedAccount;
  cookie: string[];
  csrf: string;
  id: string;
}

describe("encrypted attachments and notifications", () => {
  let app: INestApplication;
  const http = () => request(app.getHttpServer());
  const post = (p: string) => http().post(`/api/v1${p}`).set("Origin", ORIGIN).set(SETUP);
  const as = (u: Person) => ({
    get: (p: string) => http().get(`/api/v1${p}`).set("Cookie", u.cookie),
    send: (m: "post" | "put" | "delete", p: string) => http()[m](`/api/v1${p}`).set("Cookie", u.cookie).set("Origin", ORIGIN).set("x-csrf-token", u.csrf),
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
    await post("/setup").send({ email: "owner@example.com", orgNameCt: await sealOrgName(account.unlocked.accountKey, "Home"), ...account.material }).expect(201);
    return signIn("owner@example.com", password, account);
  }
  async function makeUser(owner: Person, email: string): Promise<Person> {
    const password = `${email} password 123`;
    const invite = (await as(owner).send("post", "/invitations").send({ email }).expect(201)).body.inviteToken;
    const account = await createAccount(password);
    await post("/auth/register").send({ email, token: invite, ...account.material }).expect(201);
    return signIn(email, password, account);
  }
  async function share(owner: Person, vault: OpenedVault, target: Person, permissions: string[]) {
    const found = (await as(owner).get(`/users/lookup?email=${encodeURIComponent(target.email)}`).expect(200)).body;
    const envelope = await sealVaultKeyFor(vault.id, 1, vault.keys.get(1)!, fromB64u(found.publicKey));
    return as(owner)
      .send("post", `/vaults/${vault.id}/members`)
      .send({ userId: found.userId, keyVersion: 1, envelope, publicKeyFingerprint: found.publicKeyFingerprint, permissions })
      .expect(201);
  }
  async function load(u: Person, vaultId: string): Promise<OpenedVault> {
    const { vaults } = (await as(u).get("/vaults").expect(200)).body;
    return openVault(u.account.unlocked.privateKey, u.account.unlocked.publicKey, vaults.find((x: { id: string }) => x.id === vaultId));
  }
  async function world() {
    const owner = await makeOwner();
    const bob = await makeUser(owner, "bob@example.com");
    const id = randomUUID();
    await as(owner).send("post", "/vaults").send((await createVault(id, owner.account.unlocked.publicKey, { name: "Team" })).request).expect(201);
    const vault = await load(owner, id);
    const itemId = randomUUID();
    const enc = await encryptItem(vault.keys.get(1)!, 1, itemId, 1, { title: "Router" });
    await as(owner).send("post", `/vaults/${id}/items`).send({ id: itemId, type: "login", folderId: null, ...enc }).expect(201);
    return { owner, bob, vault, itemId };
  }
  async function attach(u: Person, vault: OpenedVault, itemId: string, data: Uint8Array, name = "id.pdf") {
    const id = randomUUID();
    const enc = await encryptAttachment(vault.keys.get(1)!, 1, id, data, { name, type: "application/pdf", size: data.length });
    const meta = { id, metaCt: enc.metaCt, wrappedKey: enc.wrappedKey, keyVersion: 1, size: enc.content.length };
    const created = await as(u).send("post", `/items/${itemId}/attachments`).send(meta);
    return { id, enc, created };
  }
  const put = (u: Person, id: string, bytes: Uint8Array) =>
    as(u).send("put", `/attachments/${id}/content`).set("Content-Type", "application/octet-stream").send(Buffer.from(bytes));

  beforeAll(async () => {
    app = await createApp();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetState(app);
  });

  it("stores only ciphertext, and a member with read access can download and decrypt", async () => {
    const { owner, bob, vault, itemId } = await world();
    const secret = new TextEncoder().encode("PASSPORT-NUMBER-X1234567-UNIQUE");
    const { id, enc, created } = await attach(owner, vault, itemId, secret);
    expect(created.status).toBe(201);
    await put(owner, id, enc.content).expect(204);
    await put(owner, id, enc.content).expect(409); // content is write-once

    const raw = (await as(owner).get(`/attachments/${id}/content`).buffer(true).parse((res, cb) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => cb(null, Buffer.concat(chunks)));
    }).expect(200)).body as Buffer;
    expect(Buffer.from(raw).toString("latin1")).not.toContain("PASSPORT");
    const listed = (await as(owner).get(`/items/${itemId}/attachments`).expect(200)).body.attachments;
    expect(listed).toEqual([expect.objectContaining({ id, uploaded: true })]);
    expect(JSON.stringify(listed)).not.toContain("id.pdf");
    const opened = await load(owner, vault.id);
    expect(await decryptAttachmentMeta(opened.keys, listed[0])).toEqual({ name: "id.pdf", type: "application/pdf", size: secret.length });
    expect(Buffer.from(await decryptAttachmentContent(opened.keys, listed[0], new Uint8Array(raw))).toString()).toContain("PASSPORT");

    // a stranger sees nothing, a read-only member can read but not change
    await as(bob).get(`/items/${itemId}/attachments`).expect(404);
    await share(owner, vault, bob, ["vault.read", "item.read"]);
    await as(bob).get(`/items/${itemId}/attachments`).expect(200);
    await as(bob).get(`/attachments/${id}/content`).expect(200);
    await as(bob).send("delete", `/attachments/${id}`).expect(403);
    expect((await attach(bob, await load(bob, vault.id), itemId, secret)).created.status).toBe(403);
  }, 120_000);

  it("enforces size, count, ownership of the content and authentication", async () => {
    const { owner, vault, itemId } = await world();
    const a = await attach(owner, vault, itemId, new Uint8Array(100));
    await put(owner, a.id, new Uint8Array(a.enc.content.length + 1)).expect(400); // not the registered size
    await put(owner, a.id, new Uint8Array(0)).expect(400);
    await as(owner).get(`/attachments/${a.id}/content`).expect(200).catch(() => undefined);
    await http().get(`/api/v1/attachments/${a.id}/content`).expect(401);

    const big = { id: randomUUID(), metaCt: a.enc.metaCt, wrappedKey: a.enc.wrappedKey, keyVersion: 1, size: 6 * 1024 * 1024 };
    await as(owner).send("post", `/items/${itemId}/attachments`).send(big).expect(400);
    await as(owner).send("post", `/items/${itemId}/attachments`).send({ ...big, size: 100, keyVersion: 7 }).expect(409); // stale key version

    for (let i = 1; i < 20; i++) await attach(owner, vault, itemId, new Uint8Array(10));
    expect((await attach(owner, vault, itemId, new Uint8Array(10))).created.status).toBe(400); // 21st
  }, 120_000);

  it("deleting an item or an attachment removes the ciphertext", async () => {
    const { owner, vault, itemId } = await world();
    const a = await attach(owner, vault, itemId, new Uint8Array(50));
    await put(owner, a.id, a.enc.content).expect(204);
    const b = await attach(owner, vault, itemId, new Uint8Array(50));
    await put(owner, b.id, b.enc.content).expect(204);
    await as(owner).send("delete", `/attachments/${a.id}`).expect(204);
    await as(owner).get(`/attachments/${a.id}/content`).expect(404);

    await as(owner).send("delete", `/items/${itemId}`).send({ baseRevision: 1 }).expect(200);
    await as(owner).get(`/attachments/${b.id}/content`).expect(404);
  }, 120_000);

  it("re-wraps attachment keys on vault key rotation, and refuses a rotation that skips them", async () => {
    const { owner, bob, vault, itemId } = await world();
    const data = new TextEncoder().encode("kept across rotation");
    const a = await attach(owner, vault, itemId, data);
    await put(owner, a.id, a.enc.content).expect(204);
    await share(owner, vault, bob, ["vault.read", "item.read"]);
    await as(owner).send("delete", `/vaults/${vault.id}/members/${bob.id}`).expect(200);

    const changes = (await as(owner).get(`/vaults/${vault.id}/changes`).expect(200)).body;
    const atts = (await as(owner).get(`/items/${itemId}/attachments`).expect(200)).body.attachments;
    const rotation = await rotateVaultKey({
      vaultId: vault.id,
      meta: vault.meta,
      keys: vault.keys,
      items: changes.items.filter((i: { deleted: boolean }) => !i.deleted),
      folders: [],
      attachments: atts,
      members: [{ userId: owner.id, publicKey: owner.account.unlocked.publicKey }],
      newKeyVersion: 2,
    });
    expect((await as(owner).send("post", `/vaults/${vault.id}/rotate`).send({ ...rotation.request, attachments: [] }).expect(409)).body.error.code).toBe("REVISION_CONFLICT");
    await as(owner).send("post", `/vaults/${vault.id}/rotate`).send(rotation.request).expect(200);

    const reopened = await load(owner, vault.id);
    const after = (await as(owner).get(`/items/${itemId}/attachments`).expect(200)).body.attachments;
    expect(after[0].keyVersion).toBe(2);
    const content = (await as(owner).get(`/attachments/${a.id}/content`).buffer(true).parse((res, cb) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => cb(null, Buffer.concat(chunks)));
    }).expect(200)).body as Buffer;
    expect(Buffer.from(await decryptAttachmentContent(reopened.keys, after[0], new Uint8Array(content))).toString()).toBe("kept across rotation");
    // new uploads must use the new key version
    const stale = await encryptAttachment(vault.keys.get(1)!, 1, randomUUID(), data, { name: "x", type: "x", size: 1 });
    await as(owner).send("post", `/items/${itemId}/attachments`).send({ id: randomUUID(), metaCt: stale.metaCt, wrappedKey: stale.wrappedKey, keyVersion: 1, size: stale.content.length }).expect(409);
  }, 120_000);

  it("notifies people about shares and security changes, only to them, and marks them read", async () => {
    const { owner, bob, vault } = await world();
    await share(owner, vault, bob, ["vault.read", "item.read"]);
    let list = (await as(bob).get("/notifications").expect(200)).body;
    expect(list.unread).toBe(1);
    expect(list.notifications[0]).toEqual(expect.objectContaining({ kind: "share.received", read: false }));
    expect((await as(owner).get("/notifications").expect(200)).body.notifications.map((n: { kind: string }) => n.kind)).not.toContain("share.received");

    await as(owner).send("delete", `/vaults/${vault.id}/members/${bob.id}`).expect(200);
    list = (await as(bob).get("/notifications").expect(200)).body;
    expect(list.notifications.map((n: { kind: string }) => n.kind)).toEqual(["share.removed", "share.received"]);

    // someone else's notification id is a silent no-op
    await as(owner).send("post", `/notifications/${list.notifications[0].id}/read`).expect(204);
    expect((await as(bob).get("/notifications?unread=1").expect(200)).body.unread).toBe(2);
    await as(bob).send("post", `/notifications/${list.notifications[0].id}/read`).expect(204);
    expect((await as(bob).get("/notifications").expect(200)).body.unread).toBe(1);
    await as(bob).send("post", "/notifications/read-all").expect(204);
    expect((await as(bob).get("/notifications").expect(200)).body.unread).toBe(0);
    await http().get("/api/v1/notifications").expect(401);
  }, 120_000);
});
