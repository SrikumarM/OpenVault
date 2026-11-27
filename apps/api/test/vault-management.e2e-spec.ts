import "reflect-metadata";
import { randomUUID } from "node:crypto";
import type { INestApplication } from "@nestjs/common";
import { hash } from "@node-rs/argon2";
import request from "supertest";
import { PrismaService } from "../src/common/prisma.service";
import { RbacService } from "../src/rbac/rbac.service";
import { ORIGIN, createApp, keyMaterial, resetState, rnd, SETUP } from "./helpers";

interface Session {
  userId: string;
  cookie: string[];
  csrf: string;
  authKey: string;
}

/** Looks like a stored ciphertext to the server: a JSON header naming the key it was made with. */
const sealed = (kid: string) => Buffer.from(JSON.stringify({ v: 1, alg: "A256GCM", kid, iv: rnd(12), ct: rnd(48) })).toString("base64url");

describe("vaults: several per person, list, rename, delete, move items between them", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let orgId: string;
  const http = () => request(app.getHttpServer());

  async function userSession(email: string): Promise<Session> {
    const authKey = rnd(32);
    const user = await prisma.user.create({ data: { email, status: "ACTIVE", authHash: await hash(authKey) } });
    await prisma.membership.create({ data: { orgId, userId: user.id } });
    const res = await http().post("/api/v1/auth/login").set("Origin", ORIGIN).send({ email, authKey }).expect(200);
    return { userId: user.id, cookie: res.headers["set-cookie"] as unknown as string[], csrf: res.body.csrfToken, authKey };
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
  const confirm = (s: Session) => as(s).write("post", "/auth/step-up").send({ authKey: s.authKey }).expect(204);
  const share = async (vault: string, to: Session, permissions: string[]) => {
    await prisma.keyEnvelope.create({ data: { vaultId: vault, userId: to.userId, keyVersion: 1, envelope: Buffer.from(rnd(100), "base64url") } });
    for (const permission of permissions) await prisma.grant.create({ data: { userId: to.userId, permission, effect: "ALLOW", scopeType: "vault", scopeId: vault } });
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

  it("a person owns several vaults; the list shows their own first, then shared ones, with owners and counts", async () => {
    const alice = await userSession("alice@example.com");
    const bob = await userSession("bob@example.com");
    const personal = await newVault(alice);
    const work = await newVault(alice);
    const bobs = await newVault(bob);
    await share(bobs, alice, ["vault.read", "item.read"]);
    await share(work, bob, ["vault.read", "item.read"]);
    await as(alice).write("post", `/vaults/${work}/items`).send({ id: randomUUID(), type: "login", wrappedDek: rnd(60), payloadCt: rnd(120), keyVersion: 1 }).expect(201);

    const list = (await as(alice).get("/vaults").expect(200)).body;
    expect(list.vaults.map((v: { id: string }) => v.id)).toEqual([personal, work, bobs]);
    expect(list.vaults[1]).toMatchObject({ id: work, kind: "STANDARD", owner: true, ownerEmail: "alice@example.com", members: 2, items: 1 });
    expect(list.vaults[2]).toMatchObject({ id: bobs, owner: false, ownerEmail: "bob@example.com" });
    expect(list.limit).toBe(50);
    expect(await prisma.auditEvent.count({ where: { action: "vault.create" } })).toBe(3);
  });

  it("creating more than the first vault needs vault.create, which an administrator can deny", async () => {
    const alice = await userSession("alice@example.com");
    await newVault(alice); // the first one is always allowed
    await prisma.grant.create({ data: { userId: alice.userId, permission: "vault.create", effect: "DENY", scopeType: "organization", scopeId: orgId } });
    expect(code(await as(alice).write("post", "/vaults").send({ id: randomUUID(), metaCt: rnd(40), envelope: rnd(100) }).expect(403))).toBe("PERMISSION_DENIED");
  });

  it("the owner deletes a vault after confirming their password; members are told and lose access", async () => {
    const alice = await userSession("alice@example.com");
    const bob = await userSession("bob@example.com");
    const keep = await newVault(alice);
    const gone = await newVault(alice);
    await share(gone, bob, ["vault.read", "item.read", "vault.delete"]);
    const folder = randomUUID();
    await as(alice).write("post", `/vaults/${gone}/folders`).send({ id: folder, parentId: null, nameCt: rnd(30) }).expect(201);
    await prisma.grant.create({ data: { userId: bob.userId, permission: "item.read", effect: "ALLOW", scopeType: "folder", scopeId: folder } });

    expect(code(await as(alice).write("delete", `/vaults/${gone}`).expect(403))).toBe("STEP_UP_REQUIRED");
    await confirm(bob);
    expect(code(await as(bob).write("delete", `/vaults/${gone}`).expect(403))).toBe("PERMISSION_DENIED"); // not the owner, whatever the grant
    await confirm(alice);
    expect((await as(alice).write("delete", `/vaults/${gone}`).expect(200)).body).toMatchObject({ id: gone, folders: 1 });

    expect(await prisma.vault.count({ where: { id: gone } })).toBe(0);
    expect(await prisma.grant.count({ where: { scopeId: { in: [gone, folder] } } })).toBe(0);
    expect(await prisma.notification.count({ where: { userId: bob.userId, kind: "share.removed" } })).toBe(1);
    await as(bob).get(`/vaults/${gone}/changes?cursor=0&limit=10`).expect(404);
    expect(await prisma.auditEvent.count({ where: { action: "vault.delete" } })).toBe(1);

    // the last one stays
    expect(code(await as(alice).write("delete", `/vaults/${keep}`).expect(409))).toBe("LAST_VAULT");
  });

  it("renaming stores the new ciphertext, only for someone allowed, and only under the current key", async () => {
    const alice = await userSession("alice@example.com");
    const bob = await userSession("bob@example.com");
    const vault = await newVault(alice);
    await share(vault, bob, ["vault.read", "item.read"]);

    const fresh = rnd(60);
    await as(alice).write("put", `/vaults/${vault}/meta`).send({ keyVersion: 1, metaCt: fresh }).expect(200);
    const mine = (await as(alice).get("/vaults").expect(200)).body.vaults[0];
    expect(mine.metaCt).toBe(fresh);
    expect(mine.revision).toBeGreaterThan(0);

    await as(bob).write("put", `/vaults/${vault}/meta`).send({ keyVersion: 1, metaCt: rnd(60) }).expect(403); // read-only member
    const stale = await as(alice).write("put", `/vaults/${vault}/meta`).send({ keyVersion: 2, metaCt: rnd(60) }).expect(409);
    expect(stale.body.error.code).toBe("KEY_VERSION_STALE");
    await as(alice).write("put", `/vaults/${randomUUID()}/meta`).send({ keyVersion: 1, metaCt: rnd(60) }).expect(404);
    expect(await prisma.auditEvent.count({ where: { action: "vault.rename" } })).toBe(1);
  });

  it("the owner of an organization is not a member of everyone's vaults", async () => {
    await resetState(app); // setup makes its own organization
    const owner = keyMaterial("owner@example.com");
    await http().post("/api/v1/setup").set("Origin", ORIGIN).set(SETUP).send(owner).expect(201);
    const login = await http().post("/api/v1/auth/login").set("Origin", ORIGIN).send({ email: owner.email, authKey: owner.authKey }).expect(200);
    const admin: Session = { userId: login.body.user.id, cookie: login.headers["set-cookie"] as unknown as string[], csrf: login.body.csrfToken, authKey: owner.authKey };
    orgId = (await prisma.organization.findFirstOrThrow()).id;
    const alice = await userSession("alice@example.com");
    const vault = await newVault(alice);
    await as(admin).write("put", `/vaults/${vault}/meta`).send({ keyVersion: 1, metaCt: rnd(60) }).expect(404);
    await confirm(admin);
    await as(admin).write("delete", `/vaults/${vault}`).expect(404);
    expect(await prisma.vault.count({ where: { id: vault } })).toBe(1);
  });

  describe("moving an item to another vault", () => {
    async function setup() {
      const alice = await userSession("alice@example.com");
      const from = await newVault(alice);
      const to = await newVault(alice);
      const id = randomUUID();
      await as(alice).write("post", `/vaults/${from}/items`).send({ id, type: "login", wrappedDek: sealed("vk:1"), payloadCt: rnd(120), keyVersion: 1 }).expect(201);
      await as(alice).write("put", `/items/${id}`).send({ baseRevision: 1, wrappedDek: sealed("vk:1"), payloadCt: rnd(120), keyVersion: 1 }).expect(200); // one earlier version
      const att = await prisma.attachment.create({ data: { itemId: id, vaultId: from, metaCt: Buffer.from(rnd(40), "base64url"), wrappedKey: Buffer.from(sealed("vk:1"), "base64url"), keyVersion: 1, size: 3, content: Buffer.from("abc"), createdBy: alice.userId } });
      return { alice, from, to, id, att };
    }

    it("re-wraps only the small keys; payload, history and files go along", async () => {
      const { alice, from, to, id, att } = await setup();
      const keys = (await as(alice).get(`/items/${id}/keys`).expect(200)).body;
      expect(keys.versions).toHaveLength(1);
      expect(keys.attachments).toEqual([{ id: att.id, wrappedKey: expect.any(String) }]);
      const before = await prisma.item.findUniqueOrThrow({ where: { id } });

      const body = {
        baseRevision: 2,
        vaultId: to,
        keyVersion: 1,
        wrappedDek: sealed("vk:1"),
        versions: keys.versions.map((v: { id: string }) => ({ id: v.id, wrappedDek: sealed("vk:1") })),
        attachments: [{ id: att.id, wrappedKey: sealed("vk:1") }],
      };
      const moved = (await as(alice).write("post", `/items/${id}/relocate`).send(body).expect(200)).body;
      expect(moved).toMatchObject({ id, vaultId: to, revision: 2 });
      const after = await prisma.item.findUniqueOrThrow({ where: { id } });
      expect(Buffer.compare(after.payloadCt, before.payloadCt)).toBe(0);
      expect(await prisma.itemVersion.count({ where: { itemId: id, vaultId: to } })).toBe(1);
      expect((await prisma.attachment.findUniqueOrThrow({ where: { id: att.id } })).vaultId).toBe(to);
      const src = (await as(alice).get(`/vaults/${from}/changes?cursor=0&limit=50`).expect(200)).body;
      expect(src.items).toHaveLength(0);
      expect(await prisma.auditEvent.count({ where: { action: "item.relocate" } })).toBe(1);
    });

    it("refuses a partial set of keys, the wrong key, a stale revision and someone without rights at both ends", async () => {
      const { alice, to, id, att } = await setup();
      const keys = (await as(alice).get(`/items/${id}/keys`).expect(200)).body;
      const good = {
        baseRevision: 2,
        vaultId: to,
        keyVersion: 1,
        wrappedDek: sealed("vk:1"),
        versions: keys.versions.map((v: { id: string }) => ({ id: v.id, wrappedDek: sealed("vk:1") })),
        attachments: [{ id: att.id, wrappedKey: sealed("vk:1") }],
      };
      expect(code(await as(alice).write("post", `/items/${id}/relocate`).send({ ...good, versions: [] }).expect(409))).toBe("SCOPE_CHANGED");
      expect(code(await as(alice).write("post", `/items/${id}/relocate`).send({ ...good, wrappedDek: sealed("vk:2") }).expect(409))).toBe("WRONG_KEY");
      expect(code(await as(alice).write("post", `/items/${id}/relocate`).send({ ...good, baseRevision: 1 }).expect(409))).toBe("REVISION_CONFLICT");

      const bob = await userSession("bob@example.com");
      const bobs = await newVault(bob);
      // Alice may not put things into Bob's vault
      await as(alice).write("post", `/items/${id}/relocate`).send({ ...good, vaultId: bobs }).expect(404);
      await as(alice).write("post", `/items/${id}/relocate`).send(good).expect(200);
    });
  });
});
