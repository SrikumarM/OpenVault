import "reflect-metadata";
import { randomUUID } from "node:crypto";
import type { INestApplication } from "@nestjs/common";
import { hash } from "@node-rs/argon2";
import request from "supertest";
import { PrismaService } from "../src/common/prisma.service";
import { ORIGIN, createApp, keyMaterial, resetState, rnd } from "./helpers";

interface Session {
  userId: string;
  cookie: string[];
  csrf: string;
  authKey: string;
}

describe("several vaults: list, rename, delete, limit", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const http = () => request(app.getHttpServer());

  async function userSession(email: string): Promise<Session> {
    const authKey = rnd(32);
    const user = await prisma.user.create({ data: { email, status: "ACTIVE", authHash: await hash(authKey) } });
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

  it("a person can own several vaults, and the list says which are theirs and how many people share each", async () => {
    const alice = await userSession("alice@example.com");
    const bob = await userSession("bob@example.com");
    const personal = await newVault(alice);
    const team = await newVault(alice);
    const bobs = await newVault(bob);
    await share(team, bob, ["vault.read", "item.read"]);

    const list = (await as(alice).get("/vaults").expect(200)).body.vaults;
    expect(list.map((v: { id: string }) => v.id)).toEqual([personal, team]); // oldest first
    expect(list.find((v: { id: string }) => v.id === personal)).toMatchObject({ owner: true, members: 1 });
    expect(list.find((v: { id: string }) => v.id === team)).toMatchObject({ owner: true, members: 2 });

    const seenByBob = (await as(bob).get("/vaults").expect(200)).body.vaults;
    expect(seenByBob.map((v: { id: string }) => v.id).sort()).toEqual([team, bobs].sort());
    expect(seenByBob.find((v: { id: string }) => v.id === team)).toMatchObject({ owner: false, members: 2 });
  });

  it("limits how many vaults one person can own", async () => {
    const alice = await userSession("alice@example.com");
    // the test configuration leaves the default of 50: fill up to the limit directly, then try one more
    await prisma.vault.createMany({ data: Array.from({ length: 50 }, () => ({ id: randomUUID(), ownerId: alice.userId, metaCt: Buffer.alloc(32, 1) })) });
    const res = await as(alice).write("post", "/vaults").send({ id: randomUUID(), metaCt: rnd(40), envelope: rnd(100) }).expect(409);
    expect(res.body.error.code).toBe("VAULT_LIMIT");
    const bob = await userSession("bob@example.com");
    await newVault(bob); // the limit is per person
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

  it("deleting a vault needs the owner and a fresh password check, and removes everything", async () => {
    const alice = await userSession("alice@example.com");
    const bob = await userSession("bob@example.com");
    const keep = await newVault(alice);
    const vault = await newVault(alice);
    await share(vault, bob, ["vault.read", "item.read", "item.delete", "vault.delete"]);
    const folder = randomUUID();
    await as(alice).write("post", `/vaults/${vault}/folders`).send({ id: folder, nameCt: rnd(30) }).expect(201);
    const item = (await as(alice).write("post", `/vaults/${vault}/items`).send({ id: randomUUID(), type: "login", wrappedDek: rnd(60), payloadCt: rnd(120), keyVersion: 1, folderId: folder }).expect(201)).body;
    await as(alice).write("put", `/items/${item.id}`).send({ baseRevision: 1, wrappedDek: rnd(60), payloadCt: rnd(120), keyVersion: 1 }).expect(200); // history
    await as(alice).write("post", `/vaults/${vault}/templates`).send({ id: randomUUID(), definitionCt: rnd(60) }).expect(201);
    await prisma.invitation.create({ data: { kind: "SHARE", email: "later@example.com", tokenHash: rnd(20), payload: { vaultId: vault, permissions: ["item.read"], expiresAt: null }, createdBy: alice.userId, expiresAt: new Date(Date.now() + 3600_000) } });

    // a member cannot, even when they were given vault.delete, and the owner first has to confirm
    await confirm(bob);
    expect((await as(bob).write("delete", `/vaults/${vault}`).expect(403)).body.error.code).toBe("OWNER_ONLY");
    expect((await as(alice).write("delete", `/vaults/${vault}`).expect(403)).body.error.code).toBe("STEP_UP_REQUIRED");
    await as(alice).write("delete", `/vaults/${randomUUID()}`).expect(404);

    await confirm(alice);
    expect((await as(alice).write("delete", `/vaults/${vault}`).expect(200)).body).toEqual({ deleted: vault });

    for (const [name, count] of [
      ["vault", await prisma.vault.count({ where: { id: vault } })],
      ["item", await prisma.item.count({ where: { vaultId: vault } })],
      ["folder", await prisma.folder.count({ where: { vaultId: vault } })],
      ["version", await prisma.itemVersion.count({ where: { vaultId: vault } })],
      ["template", await prisma.template.count({ where: { vaultId: vault } })],
      ["envelope", await prisma.keyEnvelope.count({ where: { vaultId: vault } })],
      ["grant", await prisma.grant.count({ where: { scopeType: "vault", scopeId: vault } })],
      ["pending share", await prisma.invitation.count({ where: { kind: "SHARE" } })],
    ] as const) {
      expect([name, count]).toEqual([name, 0]);
    }
    expect((await as(alice).get("/vaults").expect(200)).body.vaults.map((v: { id: string }) => v.id)).toEqual([keep]); // the other vault is untouched
    await as(alice).get(`/vaults/${vault}/changes`).expect(404);

    // the member is told, and the deletion is in the audit log with counts only
    expect((await prisma.notification.findMany({ where: { userId: bob.userId, kind: "share.removed" } })).map((n) => n.data)).toEqual([{ vaultId: vault }]);
    const audit = await prisma.auditEvent.findFirst({ where: { action: "vault.delete" } });
    expect(audit?.detail).toEqual({ items: 1, members: 1 });
    expect(audit?.resource).toBe(`vault:${vault}`);
  });

  it("the owner of an organization is not a member of everyone's vaults", async () => {
    // an organization owner administers people, not vault contents
    const owner = keyMaterial("owner@example.com");
    await http().post("/api/v1/setup").set("Origin", ORIGIN).send(owner).expect(201);
    const login = await http().post("/api/v1/auth/login").set("Origin", ORIGIN).send({ email: owner.email, authKey: owner.authKey }).expect(200);
    const admin: Session = { userId: login.body.user.id, cookie: login.headers["set-cookie"] as unknown as string[], csrf: login.body.csrfToken, authKey: owner.authKey };
    const alice = await userSession("alice@example.com");
    const vault = await newVault(alice);
    await as(admin).write("put", `/vaults/${vault}/meta`).send({ keyVersion: 1, metaCt: rnd(60) }).expect(404);
    await confirm(admin);
    await as(admin).write("delete", `/vaults/${vault}`).expect(404);
    expect(await prisma.vault.count({ where: { id: vault } })).toBe(1);
  });
});
