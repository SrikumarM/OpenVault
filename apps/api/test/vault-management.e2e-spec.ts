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

describe("the personal vault: one per person, list, rename", () => {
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

  it("everyone owns exactly one vault; the list shows it first, then vaults shared with them and who owns those", async () => {
    const alice = await userSession("alice@example.com");
    const bob = await userSession("bob@example.com");
    const personal = await newVault(alice);
    const bobs = await newVault(bob);
    await share(personal, bob, ["vault.read", "item.read"]);

    const second = await as(alice).write("post", "/vaults").send({ id: randomUUID(), metaCt: rnd(40), envelope: rnd(100) }).expect(409);
    expect(second.body.error.code).toBe("VAULT_LIMIT");

    const list = (await as(alice).get("/vaults").expect(200)).body.vaults;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: personal, owner: true, ownerEmail: "alice@example.com", members: 2 });

    const seenByBob = (await as(bob).get("/vaults").expect(200)).body.vaults;
    expect(seenByBob.map((v: { id: string }) => v.id).sort()).toEqual([personal, bobs].sort());
    expect(seenByBob.find((v: { id: string }) => v.id === personal)).toMatchObject({ owner: false, ownerEmail: "alice@example.com", members: 2 });
  });

  it("a vault cannot be deleted on its own", async () => {
    const alice = await userSession("alice@example.com");
    const vault = await newVault(alice);
    await confirm(alice);
    await as(alice).write("delete", `/vaults/${vault}`).expect(404);
    expect(await prisma.vault.count({ where: { id: vault } })).toBe(1);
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
    // an organization owner administers people, not vault contents
    const owner = keyMaterial("owner@example.com");
    await http().post("/api/v1/setup").set("Origin", ORIGIN).send(owner).expect(201);
    const login = await http().post("/api/v1/auth/login").set("Origin", ORIGIN).send({ email: owner.email, authKey: owner.authKey }).expect(200);
    const admin: Session = { userId: login.body.user.id, cookie: login.headers["set-cookie"] as unknown as string[], csrf: login.body.csrfToken, authKey: owner.authKey };
    const alice = await userSession("alice@example.com");
    const vault = await newVault(alice);
    await as(admin).write("put", `/vaults/${vault}/meta`).send({ keyVersion: 1, metaCt: rnd(60) }).expect(404);
    expect(await prisma.vault.count({ where: { id: vault } })).toBe(1);
  });
});
