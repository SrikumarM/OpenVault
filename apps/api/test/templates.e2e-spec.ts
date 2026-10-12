import "reflect-metadata";
import { randomUUID } from "node:crypto";
import type { INestApplication } from "@nestjs/common";
import { hash } from "@node-rs/argon2";
import request from "supertest";
import { PrismaService } from "../src/common/prisma.service";
import { ORIGIN, createApp, resetState, rnd } from "./helpers";

interface Session {
  userId: string;
  cookie: string[];
  csrf: string;
}

describe("item templates", () => {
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
  const newTemplate = async (s: Session, vaultId: string) => {
    const id = randomUUID();
    const res = await as(s).write("post", `/vaults/${vaultId}/templates`).send({ id, definitionCt: rnd(80) }).expect(201);
    return res.body as { id: string; revision: number; definitionCt: string };
  };
  const newFolder = async (s: Session, vaultId: string, parentId: string | null = null) => {
    const id = randomUUID();
    await as(s).write("post", `/vaults/${vaultId}/folders`).send({ id, parentId, nameCt: rnd(30) }).expect(201);
    return id;
  };
  const itemBody = (extra: object = {}) => ({ id: randomUUID(), type: "login", wrappedDek: rnd(60), payloadCt: rnd(120), keyVersion: 1, ...extra });
  const newItem = async (s: Session, vaultId: string, extra: object = {}) =>
    (await as(s).write("post", `/vaults/${vaultId}/items`).send(itemBody(extra)).expect(201)).body as { id: string; templateId: string | null; revision: number };
  const assignVault = (s: Session, vaultId: string, templateId: string | null) => as(s).write("put", `/vaults/${vaultId}/template`).send({ templateId });
  const assignFolder = (s: Session, folderId: string, templateId: string | null) => as(s).write("put", `/folders/${folderId}/template`).send({ templateId });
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
  });

  it("creates, edits and deletes a template while nothing uses it, with revision checks", async () => {
    const alice = await userSession("alice@example.com");
    const vault = await newVault(alice);
    const t = await newTemplate(alice, vault);
    expect(t.revision).toBe(1);

    const edited = (await as(alice).write("put", `/templates/${t.id}`).send({ baseRevision: 1, definitionCt: rnd(90) }).expect(200)).body;
    expect(edited.revision).toBe(2);
    const stale = await as(alice).write("put", `/templates/${t.id}`).send({ baseRevision: 1, definitionCt: rnd(90) }).expect(409);
    expect(code(stale)).toBe("REVISION_CONFLICT");

    const gone = (await as(alice).write("delete", `/templates/${t.id}`).send({ baseRevision: 2 }).expect(200)).body;
    expect(gone).toMatchObject({ deleted: true, definitionCt: null });
    await as(alice).write("put", `/templates/${t.id}`).send({ baseRevision: 3, definitionCt: rnd(90) }).expect(404);
    await as(alice).write("post", `/vaults/${vault}/templates`).send({ id: t.id, definitionCt: rnd(80) }).expect(409); // id is taken
  });

  it("templates travel in the change feed, ciphertext only, and a member without template rights cannot manage them", async () => {
    const alice = await userSession("alice@example.com");
    const bob = await userSession("bob@example.com");
    const vault = await newVault(alice);
    const t = await newTemplate(alice, vault);
    await assignVault(alice, vault, t.id).expect(200);

    await prisma.keyEnvelope.create({ data: { vaultId: vault, userId: bob.userId, keyVersion: 1, envelope: Buffer.from(rnd(100), "base64url") } });
    for (const permission of ["vault.read", "item.read", "item.create"]) {
      await prisma.grant.create({ data: { userId: bob.userId, permission, effect: "ALLOW", scopeType: "vault", scopeId: vault } });
    }
    const feed = (await as(bob).get(`/vaults/${vault}/changes?cursor=0&limit=50`).expect(200)).body;
    expect(feed.templates).toEqual([expect.objectContaining({ id: t.id, definitionCt: t.definitionCt, revision: 1, deleted: false })]);
    expect((await as(bob).get("/vaults").expect(200)).body.vaults[0].templateId).toBe(t.id);

    // adding items lets him store the copy of a library template the new item needs, nothing more
    await as(bob).write("post", `/vaults/${vault}/templates`).send({ id: randomUUID(), definitionCt: rnd(80) }).expect(201);
    await as(bob).write("put", `/templates/${t.id}`).send({ baseRevision: 1, definitionCt: rnd(80) }).expect(403);
    await as(bob).write("put", `/vaults/${vault}/template`).send({ templateId: null }).expect(403);
    // he can add an item that follows the vault's template
    await as(bob).write("post", `/vaults/${vault}/items`).send(itemBody({ templateId: t.id })).expect(201);
  });

  it("an item may use any live template of its own vault, or none; never another vault's", async () => {
    const alice = await userSession("alice@example.com");
    const vault = await newVault(alice);
    const bob = await userSession("bob@example.com");
    const plain = await newFolder(alice, vault);
    const t = await newTemplate(alice, vault);
    const other = await newTemplate(alice, vault);
    const foreign = await newTemplate(bob, await newVault(bob));
    await assignVault(alice, vault, t.id).expect(200);

    // the vault's default is only what the app offers first
    await newItem(alice, vault);
    await newItem(alice, vault, { templateId: other.id });
    const ok = await newItem(alice, vault, { folderId: plain, templateId: t.id });
    expect(ok.templateId).toBe(t.id);
    expect(code(await as(alice).write("post", `/vaults/${vault}/items`).send(itemBody({ templateId: foreign.id })).expect(404))).toBe("TEMPLATE_NOT_FOUND");
    expect(code(await as(alice).write("post", `/vaults/${vault}/items`).send(itemBody({ templateId: randomUUID() })).expect(404))).toBe("TEMPLATE_NOT_FOUND");

    // the template of an item cannot be changed afterwards (the update schema has no such field)
    await as(alice).write("put", `/items/${ok.id}`).send({ baseRevision: 1, wrappedDek: rnd(60), payloadCt: rnd(120), keyVersion: 1, templateId: other.id }).expect(400);
  });

  it("a template is frozen once an item uses it, and editable again after the items are erased", async () => {
    const alice = await userSession("alice@example.com");
    const vault = await newVault(alice);
    const t = await newTemplate(alice, vault);
    const item = await newItem(alice, vault, { templateId: t.id });

    expect(code(await as(alice).write("put", `/templates/${t.id}`).send({ baseRevision: 1, definitionCt: rnd(90) }).expect(409))).toBe("TEMPLATE_IN_USE");
    expect(code(await as(alice).write("delete", `/templates/${t.id}`).send({ baseRevision: 1 }).expect(409))).toBe("TEMPLATE_IN_USE");

    // an item in the recycle bin still counts
    await as(alice).write("delete", `/items/${item.id}`).send({ baseRevision: 1 }).expect(200);
    await as(alice).write("put", `/templates/${t.id}`).send({ baseRevision: 1, definitionCt: rnd(90) }).expect(409);

    // erased for good: the template is free again
    await as(alice).write("delete", `/items/${item.id}/purge`).expect(200);
    await as(alice).write("put", `/templates/${t.id}`).send({ baseRevision: 1, definitionCt: rnd(90) }).expect(200);
  });

  it("the default template of a vault or folder can change at any time; items keep theirs", async () => {
    const alice = await userSession("alice@example.com");
    const vault = await newVault(alice);
    const a = await newTemplate(alice, vault);
    const b = await newTemplate(alice, vault);
    const folder = await newFolder(alice, vault);
    await assignVault(alice, vault, a.id).expect(200);
    await assignFolder(alice, folder, a.id).expect(200);
    const item = await newItem(alice, vault, { folderId: folder, templateId: a.id });

    await assignVault(alice, vault, b.id).expect(200);
    await assignFolder(alice, folder, b.id).expect(200);
    await assignFolder(alice, folder, null).expect(200);
    await assignVault(alice, vault, randomUUID()).expect(404);
    const feed = (await as(alice).get(`/vaults/${vault}/changes?cursor=0&limit=50`).expect(200)).body;
    expect(feed.items.find((i: { id: string }) => i.id === item.id)).toMatchObject({ templateId: a.id });
  });

  it("items and folders move freely, whatever the defaults, and restore anywhere", async () => {
    const alice = await userSession("alice@example.com");
    const vault = await newVault(alice);
    const a = await newTemplate(alice, vault);
    const b = await newTemplate(alice, vault);
    const fa = await newFolder(alice, vault);
    const fb = await newFolder(alice, vault);
    await assignFolder(alice, fa, a.id).expect(200);
    await assignFolder(alice, fb, b.id).expect(200);
    const inner = await newFolder(alice, vault, fa);
    const item = await newItem(alice, vault, { folderId: inner, templateId: a.id });

    const body = (folderId: string | null) => ({ baseRevision: 1, wrappedDek: rnd(60), payloadCt: rnd(120), keyVersion: 1, folderId });
    await as(alice).write("put", `/items/${item.id}`).send(body(fb)).expect(200);
    await as(alice).write("put", `/folders/${inner}`).send({ baseRevision: 1, parentId: fb, nameCt: rnd(30) }).expect(200);

    await as(alice).write("delete", `/items/${item.id}`).send({ baseRevision: 2 }).expect(200);
    const back = (await as(alice).write("post", `/items/${item.id}/restore`).send({ folderId: null }).expect(200)).body;
    expect(back).toMatchObject({ folderId: null, templateId: a.id, deleted: false });
  });

  it("deleting an unused template releases the vault and folders that pointed at it", async () => {
    const alice = await userSession("alice@example.com");
    const vault = await newVault(alice);
    const t = await newTemplate(alice, vault);
    const folder = await newFolder(alice, vault);
    await assignVault(alice, vault, t.id).expect(200);
    await assignFolder(alice, folder, t.id).expect(200);

    await as(alice).write("delete", `/templates/${t.id}`).send({ baseRevision: 1 }).expect(200);
    expect((await as(alice).get("/vaults").expect(200)).body.vaults[0].templateId).toBeNull();
    const feed = (await as(alice).get(`/vaults/${vault}/changes?cursor=0&limit=50`).expect(200)).body;
    expect(feed.folders.find((f: { id: string }) => f.id === folder)).toMatchObject({ templateId: null });
  });

  it("key rotation must carry every live template", async () => {
    const alice = await userSession("alice@example.com");
    const vault = await newVault(alice);
    const t = await newTemplate(alice, vault);
    const body = (templates: object[]) => ({
      newKeyVersion: 2,
      metaCt: rnd(40),
      envelopes: [{ userId: alice.userId, envelope: rnd(100) }],
      items: [],
      folders: [],
      attachments: [],
      versions: [],
      templates,
    });
    expect(code(await as(alice).write("post", `/vaults/${vault}/rotate`).send(body([])).expect(409))).toBe("REVISION_CONFLICT");
    const fresh = rnd(90);
    await as(alice).write("post", `/vaults/${vault}/rotate`).send(body([{ id: t.id, baseRevision: 1, definitionCt: fresh }])).expect(200);
    const stored = (await as(alice).get(`/vaults/${vault}/changes?cursor=0&limit=50`).expect(200)).body.templates[0];
    expect(stored.definitionCt).toBe(fresh);
    expect(stored.revision).toBe(1); // re-wrapped in place; the revision it is bound to does not change
  });
});
