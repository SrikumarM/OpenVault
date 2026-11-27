import "reflect-metadata";
import { randomUUID } from "node:crypto";
import type { INestApplication } from "@nestjs/common";
import {
  DEFAULT_KDF,
  createAccount,
  createVault,
  decryptFolderNameWith,
  decryptItemWith,
  encryptFolderNameWith,
  encryptItemWith,
  fromB64u,
  keyringFromVault,
  newScopeKey,
  openScopeKeys,
  rewrapGoverned,
  rotateVaultKey,
  scopeKid,
  sealOrgName,
  sealScopeKeyFor,
  vaultKid,
  wrapScopeKey,
  type CreatedAccount,
  type Governed,
  type Keyring,
} from "@pm/crypto";
import request from "supertest";
import { PrismaService } from "../src/common/prisma.service";
import { ORIGIN, SETUP, createApp, resetState } from "./helpers";

interface Person {
  id: string;
  email: string;
  acct: CreatedAccount;
  cookie: string[];
  csrf: string;
}

/** Sharing one folder or one item, with the real client crypto: recipients can open that part and nothing else. */
describe("folder and item sharing (scope keys)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const http = () => request(app.getHttpServer());
  const post = (p: string) => http().post(`/api/v1${p}`).set("Origin", ORIGIN).set(SETUP);
  const as = (u: Person) => ({
    get: (p: string) => http().get(`/api/v1${p}`).set("Cookie", u.cookie),
    send: (m: "post" | "put" | "patch" | "delete", p: string) => http()[m](`/api/v1${p}`).set("Cookie", u.cookie).set("Origin", ORIGIN).set("x-csrf-token", u.csrf),
  });

  async function login(email: string, acct: CreatedAccount): Promise<Person> {
    const res = await post("/auth/login").send({ email, authKey: acct.material.authKey }).expect(200);
    return { id: res.body.user.id, email, acct, cookie: res.headers["set-cookie"] as unknown as string[], csrf: res.body.csrfToken };
  }
  async function owner(): Promise<Person> {
    const acct = await createAccount("alice account password", DEFAULT_KDF);
    await post("/setup").send({ email: "alice@example.com", orgNameCt: await sealOrgName(acct.unlocked.accountKey, "Acme"), ...acct.material }).expect(201);
    return login("alice@example.com", acct);
  }
  async function colleague(by: Person, email: string): Promise<Person> {
    const invite = (await as(by).send("post", "/invitations").send({ email }).expect(201)).body;
    const acct = await createAccount(`${email} password`, DEFAULT_KDF);
    await post("/auth/register").send({ email, token: invite.inviteToken, ...acct.material }).expect(201);
    return login(email, acct);
  }
  const lookup = async (by: Person, email: string) => (await as(by).get(`/users/lookup?email=${encodeURIComponent(email)}`).expect(200)).body as { userId: string; publicKey: string; publicKeyFingerprint: string };
  const me = (u: Person) => ({ privateKey: u.acct.unlocked.privateKey, publicKey: u.acct.unlocked.publicKey });

  let alice: Person;
  let bob: Person;
  let vaultId: string;
  let VK: Uint8Array;
  let ring: Keyring;
  const F = randomUUID(); // shared folder "Servers"
  const G = randomUUID(); // a folder inside it
  const i0 = randomUUID(); // at the vault root, never shared
  const i1 = randomUUID(); // in F
  const i2 = randomUUID(); // in G

  async function seed() {
    alice = await owner();
    bob = await colleague(alice, "bob@example.com");
    vaultId = randomUUID();
    const v = await createVault(vaultId, alice.acct.unlocked.publicKey, { name: "Personal" });
    VK = v.vaultKey;
    ring = keyringFromVault(new Map([[1, VK]]));
    await as(alice).send("post", "/vaults").send(v.request).expect(201);
    const folder = async (id: string, parentId: string | null, name: string) =>
      as(alice).send("post", `/vaults/${vaultId}/folders`).send({ id, parentId, nameCt: await encryptFolderNameWith(VK, vaultKid(1), id, 1, name) }).expect(201);
    await folder(F, null, "Servers");
    await folder(G, F, "Databases");
    const item = async (id: string, folderId: string | null, title: string) =>
      as(alice).send("post", `/vaults/${vaultId}/items`).send({ id, type: "login", folderId, templateId: null, ...(await encryptItemWith(VK, vaultKid(1), id, 1, { title })) }).expect(201);
    await item(i0, null, "Router");
    await item(i1, F, "Web 1");
    await item(i2, G, "DB 1");
    // an edit, so i1 has history to move too
    await as(alice).send("put", `/items/${i1}`).send({ baseRevision: 1, ...(await encryptItemWith(VK, vaultKid(1), i1, 2, { title: "Web 1 (new)" })) }).expect(200);
  }

  /** Shares F with Bob through the real client steps; returns the scope id and its key. */
  async function shareFolder(level: "read" | "edit") {
    const g = (await as(alice).get(`/vaults/${vaultId}/governed?scopeType=FOLDER&scopeId=${F}`).expect(200)).body as Governed & { parentKid: string };
    const id = randomUUID();
    const key = newScopeKey();
    const b = await lookup(alice, bob.email);
    const body = {
      id,
      scopeType: "FOLDER",
      scopeId: F,
      parentWrap: await wrapScopeKey(VK, g.parentKid, id, 1, key),
      rewrap: await rewrapGoverned(ring, g, key, scopeKid(id, 1)),
      templates: [],
      recipients: [{ userId: b.userId, envelope: await sealScopeKeyFor(id, 1, key, fromB64u(b.publicKey)), publicKeyFingerprint: b.publicKeyFingerprint, level }],
    };
    return { id, key, g, body };
  }

  beforeAll(async () => {
    app = await createApp();
    prisma = app.get(PrismaService);
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetState(app);
    await seed();
  }, 60_000);

  it("a shared folder: the recipient opens exactly that subtree, the server checks completeness and keys", async () => {
    const { id, key, g, body } = await shareFolder("read");
    expect(g.items.map((i) => i.id).sort()).toEqual([i1, i2].sort());
    expect(g.folders.map((f) => f.id).sort()).toEqual([F, G].sort());
    expect(g.versions).toHaveLength(1);
    expect(g.parentKid).toBe("vk:1");

    // missing something, or the wrong key, is refused
    expect((await as(alice).send("post", `/vaults/${vaultId}/scopes`).send({ ...body, rewrap: { ...body.rewrap, items: body.rewrap.items.slice(1) } }).expect(409)).body.error.code).toBe("SCOPE_CHANGED");
    const wrongly = await rewrapGoverned(ring, g, key, scopeKid(randomUUID(), 1));
    expect((await as(alice).send("post", `/vaults/${vaultId}/scopes`).send({ ...body, rewrap: wrongly }).expect(409)).body.error.code).toBe("WRONG_KEY");
    // Bob cannot share Alice's folder
    await as(bob).send("post", `/vaults/${vaultId}/scopes`).send(body).expect(404);

    await as(alice).send("post", `/vaults/${vaultId}/scopes`).send(body).expect(201);
    expect((await as(alice).send("post", `/vaults/${vaultId}/scopes`).send({ ...body, id: randomUUID() }).expect(409)).body.error.code).toBe("ALREADY_SHARED");

    // Bob sees the folder, its subfolder and both items, and can decrypt them with his envelope alone
    const shares = (await as(bob).get("/shared-with-me").expect(200)).body.shares;
    expect(shares).toHaveLength(1);
    const s = shares[0];
    expect(s.scope).toMatchObject({ scopeType: "FOLDER", scopeId: F, level: "read", ownerEmail: "alice@example.com" });
    expect(s.items.map((i: { id: string }) => i.id).sort()).toEqual([i1, i2].sort());
    const bobs = await openScopeKeys(new Map(), s.nested, [{ scopeKeyId: id, keyVersion: 1, envelope: s.envelope }], me(bob));
    const titles = await Promise.all(s.items.map((i: { id: string; revision: number; wrappedDek: string; payloadCt: string }) => decryptItemWith<{ title: string }>(bobs, i)));
    expect(titles.map((t) => t.title).sort()).toEqual(["DB 1", "Web 1 (new)"]);
    const names = await Promise.all(s.folders.map((f: { id: string; revision: number; nameCt: string }) => decryptFolderNameWith(bobs, f, f.nameCt)));
    expect(names.sort()).toEqual(["Databases", "Servers"]);

    // ...and nothing else: not the vault, not the item at the root; read-only means no changes
    await as(bob).get(`/vaults/${vaultId}/changes`).expect(404);
    await as(bob).get(`/items/${i0}`).expect(404);
    await as(bob).get(`/items/${i1}`).expect(200);
    await as(bob).get(`/items/${i1}/versions`).expect(403);
    await as(bob).send("put", `/items/${i1}`).send({ baseRevision: 2, ...(await encryptItemWith(key, scopeKid(id, 1), i1, 3, { title: "x" })) }).expect(403);

    // the owner keeps reading everything through the vault key -> scope key chain
    const scopes = (await as(alice).get(`/vaults/${vaultId}/scopes`).expect(200)).body.scopes;
    expect(scopes[0].members).toEqual([{ userId: bob.id, email: bob.email, level: "read", expiresAt: null }]);
    const owners = await openScopeKeys(keyringFromVault(new Map([[1, VK]])), scopes);
    const row = (await as(alice).get(`/items/${i2}`).expect(200)).body;
    expect((await decryptItemWith<{ title: string }>(owners, row)).title).toBe("DB 1");

    // writes inside the shared folder must use its key; moving across its edge is refused
    const n = randomUUID();
    const wrongWrite = await as(alice).send("post", `/vaults/${vaultId}/items`).send({ id: n, type: "login", folderId: F, templateId: null, ...(await encryptItemWith(VK, vaultKid(1), n, 1, { title: "n" })) }).expect(409);
    expect(wrongWrite.body.error.code).toBe("WRONG_KEY");
    await as(alice).send("post", `/vaults/${vaultId}/items`).send({ id: n, type: "login", folderId: F, templateId: null, ...(await encryptItemWith(key, scopeKid(id, 1), n, 1, { title: "n" })) }).expect(201);
    const moved = await as(alice).send("put", `/items/${i0}`).send({ baseRevision: 1, folderId: F, ...(await encryptItemWith(key, scopeKid(id, 1), i0, 2, { title: "Router" })) }).expect(409);
    expect(moved.body.error.code).toBe("SCOPE_BOUNDARY");
    expect(await prisma.notification.count({ where: { userId: bob.id, kind: "share.scope_received" } })).toBe(1);
  });

  it("edit level, expiry, removal with a new key, vault-key rotation, and stopping the share", async () => {
    const { id, key, body } = await shareFolder("read");
    await as(alice).send("post", `/vaults/${vaultId}/scopes`).send(body).expect(201);

    // edit: Bob may change an item inside (under the scope key), never delete it
    await as(alice).send("patch", `/scopes/${id}/members/${bob.id}`).send({ level: "edit" }).expect(200);
    await as(bob).send("put", `/items/${i1}`).send({ baseRevision: 2, ...(await encryptItemWith(key, scopeKid(id, 1), i1, 3, { title: "Web 1 by Bob" })) }).expect(200);
    await as(bob).send("delete", `/items/${i1}`).send({ baseRevision: 3 }).expect(403);
    await as(bob).get(`/items/${i1}/versions`).expect(200);

    // an expired share stops working at once
    await prisma.grant.updateMany({ where: { userId: bob.id, scopeId: F }, data: { expiresAt: new Date(Date.now() - 1000) } });
    await as(bob).get(`/items/${i1}`).expect(403);
    expect((await as(bob).get("/shared-with-me").expect(200)).body.shares).toHaveLength(0);
    await prisma.grant.updateMany({ where: { userId: bob.id, scopeId: F }, data: { expiresAt: null } });

    // the vault key can still be replaced: only the shared folder's key is re-wrapped, not what is inside it
    const feed = (await as(alice).get(`/vaults/${vaultId}/changes`).expect(200)).body;
    const scopes = (await as(alice).get(`/vaults/${vaultId}/scopes`).expect(200)).body.scopes;
    const extras = (await as(alice).get(`/vaults/${vaultId}/rotation-extras`).expect(200)).body;
    const rotated = await rotateVaultKey({
      vaultId,
      meta: { name: "Personal" },
      keys: new Map([[1, VK]]),
      items: feed.items.filter((i: { deleted: boolean }) => !i.deleted),
      folders: feed.folders.filter((f: { deleted: boolean }) => !f.deleted),
      templates: [],
      attachments: [],
      versions: extras.versions,
      members: [{ userId: alice.id, publicKey: alice.acct.unlocked.publicKey }],
      newKeyVersion: 2,
      scopeKeys: scopes,
    });
    expect(rotated.request.scopeKeys).toHaveLength(1);
    await as(alice).send("post", `/vaults/${vaultId}/rotate`).send(rotated.request).expect(200);
    const afterVault = (await as(alice).get(`/vaults/${vaultId}/scopes`).expect(200)).body.scopes;
    const owners = await openScopeKeys(keyringFromVault(new Map([[2, rotated.vaultKey]])), afterVault);
    expect((await decryptItemWith<{ title: string }>(owners, (await as(alice).get(`/items/${i1}`).expect(200)).body)).title).toBe("Web 1 by Bob");

    // removing Bob: access ends at once; the new key is never sealed to him
    expect((await as(alice).send("delete", `/scopes/${id}/members/${bob.id}`).expect(200)).body).toEqual({ rotationRequired: true });
    await as(bob).get(`/items/${i1}`).expect(404);
    const g = (await as(alice).get(`/vaults/${vaultId}/governed?scopeType=FOLDER&scopeId=${F}`).expect(200)).body as Governed & { parentKid: string };
    const ownerRing = await openScopeKeys(keyringFromVault(new Map([[2, rotated.vaultKey]])), afterVault);
    const key2 = newScopeKey();
    await as(alice)
      .send("post", `/scopes/${id}/rotate`)
      .send({ newKeyVersion: 2, parentWrap: await wrapScopeKey(rotated.vaultKey, g.parentKid, id, 2, key2), envelopes: [], rewrap: await rewrapGoverned(ownerRing, g, key2, scopeKid(id, 2)), templates: [] })
      .expect(200);
    const row = (await as(alice).get(`/items/${i1}`).expect(200)).body;
    await expect(decryptItemWith(new Map([[scopeKid(id, 1), key]]), row)).rejects.toThrow(); // Bob's old key no longer opens it

    // stop sharing: everything goes back under the vault key
    const g2 = (await as(alice).get(`/vaults/${vaultId}/governed?scopeType=FOLDER&scopeId=${F}`).expect(200)).body as Governed & { parentKid: string };
    const ring2 = await openScopeKeys(keyringFromVault(new Map([[2, rotated.vaultKey]])), (await as(alice).get(`/vaults/${vaultId}/scopes`).expect(200)).body.scopes);
    await as(alice).send("delete", `/scopes/${id}`).send({ rewrap: await rewrapGoverned(ring2, g2, rotated.vaultKey, vaultKid(2)) }).expect(200);
    expect(await prisma.scopeKey.count()).toBe(0);
    const back = (await as(alice).get(`/items/${i2}`).expect(200)).body;
    expect((await decryptItemWith<{ title: string }>(keyringFromVault(new Map([[2, rotated.vaultKey]])), back)).title).toBe("DB 1");
  });

  it("a single item can be shared on its own", async () => {
    const carol = await colleague(alice, "carol@example.com");
    const g = (await as(alice).get(`/vaults/${vaultId}/governed?scopeType=ITEM&scopeId=${i0}`).expect(200)).body as Governed & { parentKid: string };
    expect(g.items.map((i) => i.id)).toEqual([i0]);
    const id = randomUUID();
    const key = newScopeKey();
    const c = await lookup(alice, carol.email);
    await as(alice)
      .send("post", `/vaults/${vaultId}/scopes`)
      .send({
        id,
        scopeType: "ITEM",
        scopeId: i0,
        parentWrap: await wrapScopeKey(VK, g.parentKid, id, 1, key),
        rewrap: await rewrapGoverned(ring, g, key, scopeKid(id, 1)),
        templates: [],
        recipients: [{ userId: c.userId, envelope: await sealScopeKeyFor(id, 1, key, fromB64u(c.publicKey)), publicKeyFingerprint: c.publicKeyFingerprint, level: "edit" }],
      })
      .expect(201);
    const s = (await as(carol).get("/shared-with-me").expect(200)).body.shares[0];
    expect(s.items.map((i: { id: string }) => i.id)).toEqual([i0]);
    expect(s.folders).toEqual([]);
    const carols = await openScopeKeys(new Map(), s.nested, [{ scopeKeyId: id, keyVersion: 1, envelope: s.envelope }], me(carol));
    expect((await decryptItemWith<{ title: string }>(carols, s.items[0])).title).toBe("Router");
    await as(carol).send("put", `/items/${i0}`).send({ baseRevision: 1, ...(await encryptItemWith(key, scopeKid(id, 1), i0, 2, { title: "Router (Carol)" })) }).expect(200);
    await as(carol).get(`/items/${i1}`).expect(404);
    // an item cannot create things around it, and Bob has nothing
    await as(carol).send("post", `/vaults/${vaultId}/items`).send({ id: randomUUID(), type: "login", folderId: null, templateId: null, ...(await encryptItemWith(key, scopeKid(id, 1), randomUUID(), 1, { title: "no" })) }).expect(404);
    expect((await as(bob).get("/shared-with-me").expect(200)).body.shares).toEqual([]);

    // an organization Deny on reading wins over the shared item too (ADR-017)
    const orgId = (await prisma.organization.findFirstOrThrow()).id;
    await prisma.grant.create({ data: { userId: carol.id, permission: "item.read", effect: "DENY", scopeType: "organization", scopeId: orgId } });
    await as(carol).get(`/items/${i0}`).expect(403);
    expect((await as(carol).get("/shared-with-me").expect(200)).body.shares).toEqual([]);
  });

  it("an organization Deny on reading wins over a shared folder (ADR-017)", async () => {
    const { body } = await shareFolder("edit");
    await as(alice).send("post", `/vaults/${vaultId}/scopes`).send(body).expect(201);
    expect((await as(bob).get("/shared-with-me").expect(200)).body.shares).toHaveLength(1);
    const orgId = (await prisma.organization.findFirstOrThrow()).id;
    await prisma.grant.create({ data: { userId: bob.id, permission: "item.read", effect: "DENY", scopeType: "organization", scopeId: orgId } });
    await as(bob).get(`/items/${i1}`).expect(403);
    expect((await as(bob).get("/shared-with-me").expect(200)).body.shares).toEqual([]);
  });
});
