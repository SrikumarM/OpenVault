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

describe("template libraries: a personal one and the organization's", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let orgId: string;
  const http = () => request(app.getHttpServer());

  async function userSession(email: string, isOwner = false): Promise<Session> {
    const authKey = rnd(32);
    const publicKey = rnd(32);
    const fingerprint = fp(publicKey);
    const user = await prisma.user.create({ data: { email, status: "ACTIVE", authHash: await hash(authKey), publicKey: Buffer.from(publicKey, "base64url"), publicKeyFingerprint: fingerprint } });
    await prisma.membership.create({ data: { orgId, userId: user.id, isOwner } });
    const res = await http().post("/api/v1/auth/login").set("Origin", ORIGIN).send({ email, authKey }).expect(200);
    return { userId: user.id, cookie: res.headers["set-cookie"] as unknown as string[], csrf: res.body.csrfToken, fingerprint };
  }
  const as = (s: Session) => ({
    get: (p: string) => http().get(`/api/v1${p}`).set("Cookie", s.cookie),
    write: (method: "post" | "put" | "delete", p: string) =>
      http()[method](`/api/v1${p}`).set("Cookie", s.cookie).set("Origin", ORIGIN).set("x-csrf-token", s.csrf),
  });
  const create = (s: Session, library?: "personal" | "organization") => {
    const id = randomUUID();
    return { id, res: as(s).write("post", "/vaults").send({ id, metaCt: rnd(40), envelope: rnd(100), ...(library ? { library } : {}) }) };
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

  it("a personal library holds templates only, is private, and is not listed among vaults", async () => {
    const alice = await userSession("alice@example.com");
    const bob = await userSession("bob@example.com");
    const vault = create(alice);
    await vault.res.expect(201);
    const lib = create(alice, "personal");
    await lib.res.expect(201);
    expect(code(await create(alice, "personal").res.expect(409))).toBe("LIBRARY_EXISTS");

    expect((await as(alice).get("/vaults").expect(200)).body.vaults.map((v: { id: string }) => v.id)).toEqual([vault.id]);
    const libs = (await as(alice).get("/libraries").expect(200)).body;
    expect(libs.personal).toMatchObject({ id: lib.id, kind: "LIBRARY", envelopes: [expect.objectContaining({ keyVersion: 1 })] });
    expect(libs.organization).toBeNull();

    await as(alice).write("post", `/vaults/${lib.id}/templates`).send({ id: randomUUID(), definitionCt: rnd(80) }).expect(201);
    const item = { id: randomUUID(), type: "login", wrappedDek: rnd(60), payloadCt: rnd(120), keyVersion: 1 };
    expect(code(await as(alice).write("post", `/vaults/${lib.id}/items`).send(item).expect(409))).toBe("VAULT_KIND");
    expect(code(await as(alice).write("post", `/vaults/${lib.id}/folders`).send({ id: randomUUID(), parentId: null, nameCt: rnd(30) }).expect(409))).toBe("VAULT_KIND");
    expect(code(await as(alice).write("put", `/vaults/${lib.id}/template`).send({ templateId: null }).expect(409))).toBe("VAULT_KIND");
    expect((await as(alice).get(`/vaults/${lib.id}/changes?cursor=0&limit=10`).expect(200)).body.templates).toHaveLength(1);

    await as(bob).get(`/vaults/${lib.id}/changes?cursor=0&limit=10`).expect(404);
    expect((await as(bob).get("/libraries").expect(200)).body.personal).toBeNull();
  });

  it("the organization's library: managers create and edit it and seal its key for members, who can only read", async () => {
    const owner = await userSession("owner@example.com", true);
    const bob = await userSession("bob@example.com");

    expect(code(await create(bob, "organization").res.expect(403))).toBe("PERMISSION_DENIED");
    const lib = create(owner, "organization");
    await lib.res.expect(201);
    expect(code(await create(owner, "organization").res.expect(409))).toBe("LIBRARY_EXISTS");

    const seen = (await as(owner).get("/libraries").expect(200)).body.organization;
    expect(seen).toMatchObject({ id: lib.id, canManage: true, keyVersion: 1, leavers: [] });
    expect(seen.pending).toEqual([expect.objectContaining({ userId: bob.userId, email: "bob@example.com", publicKeyFingerprint: bob.fingerprint })]);

    // before his key is sealed, Bob sees that it exists but cannot open it
    const early = (await as(bob).get("/libraries").expect(200)).body.organization;
    expect(early).toMatchObject({ id: lib.id, canManage: false, envelopes: [], pending: [] });
    await as(bob).get(`/vaults/${lib.id}/changes?cursor=0&limit=10`).expect(404);

    const t = randomUUID();
    await as(owner).write("post", `/vaults/${lib.id}/templates`).send({ id: t, definitionCt: rnd(80) }).expect(201);
    await as(owner)
      .write("post", `/vaults/${lib.id}/members`)
      .send({ userId: bob.userId, keyVersion: 1, envelope: rnd(100), publicKeyFingerprint: bob.fingerprint, permissions: ["vault.read", "template.read"] })
      .expect(201);
    expect(await prisma.notification.count({ where: { userId: bob.userId } })).toBe(0); // routine, not news
    expect((await as(owner).get("/libraries").expect(200)).body.organization.pending).toEqual([]);

    expect((await as(bob).get(`/vaults/${lib.id}/changes?cursor=0&limit=10`).expect(200)).body.templates).toHaveLength(1);
    await as(bob).write("post", `/vaults/${lib.id}/templates`).send({ id: randomUUID(), definitionCt: rnd(80) }).expect(403);
    await as(bob).write("put", `/templates/${t}`).send({ baseRevision: 1, definitionCt: rnd(80) }).expect(403);
    // library templates stay editable: no item ever uses them
    await as(owner).write("put", `/templates/${t}`).send({ baseRevision: 1, definitionCt: rnd(80) }).expect(200);
    // the organization's library is not in anyone's vault list
    expect((await as(bob).get("/vaults").expect(200)).body.vaults).toEqual([]);
  });

  it("leaving the organization cuts access at once, and managers are told to replace the key", async () => {
    const owner = await userSession("owner@example.com", true);
    const bob = await userSession("bob@example.com");
    const lib = create(owner, "organization");
    await lib.res.expect(201);
    await as(owner)
      .write("post", `/vaults/${lib.id}/members`)
      .send({ userId: bob.userId, keyVersion: 1, envelope: rnd(100), publicKeyFingerprint: bob.fingerprint, permissions: ["vault.read", "template.read"] })
      .expect(201);
    await as(bob).get(`/vaults/${lib.id}/changes?cursor=0&limit=10`).expect(200);

    await prisma.membership.updateMany({ where: { userId: bob.userId }, data: { suspendedAt: new Date() } });
    await as(bob).get(`/vaults/${lib.id}/changes?cursor=0&limit=10`).expect(404);
    expect((await as(owner).get("/libraries").expect(200)).body.organization.leavers).toEqual([bob.userId]);

    await as(owner).write("delete", `/vaults/${lib.id}/members/${bob.userId}`).expect(200);
    await as(owner)
      .write("post", `/vaults/${lib.id}/rotate`)
      .send({ newKeyVersion: 2, metaCt: rnd(40), envelopes: [{ userId: owner.userId, envelope: rnd(100) }], items: [], folders: [], templates: [], versions: [], attachments: [] })
      .expect(200);
    expect((await as(owner).get("/libraries").expect(200)).body.organization).toMatchObject({ keyVersion: 2, leavers: [] });
  });
});
