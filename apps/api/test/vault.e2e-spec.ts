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

describe("vaults, items, folders, sync", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const http = () => request(app.getHttpServer());

  /** Creates an active user directly (registration methods come later) and logs in through the real endpoint. */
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
  const itemBody = (extra: object = {}) => ({
    id: randomUUID(),
    type: "login",
    wrappedDek: rnd(60),
    payloadCt: rnd(120),
    keyVersion: 1,
    ...extra,
  });
  const updateBody = (baseRevision: number, extra: object = {}) => ({
    baseRevision,
    wrappedDek: rnd(60),
    payloadCt: rnd(120),
    keyVersion: 1,
    ...extra,
  });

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

  describe("vault ownership and isolation", () => {
    it("lists a vault with its key envelope for the owner only", async () => {
      const alice = await userSession("alice@example.com");
      const bob = await userSession("bob@example.com");
      const id = await newVault(alice);

      const mine = (await as(alice).get("/vaults").expect(200)).body.vaults;
      expect(mine).toHaveLength(1);
      expect(mine[0].id).toBe(id);
      expect(mine[0].envelopes).toHaveLength(1);
      expect((await as(bob).get("/vaults").expect(200)).body.vaults).toHaveLength(0);
    });

    it("hides other users' vaults and items behind 404, not 403", async () => {
      const alice = await userSession("alice@example.com");
      const bob = await userSession("bob@example.com");
      const vaultId = await newVault(alice);
      const item = (await as(alice).write("post", `/vaults/${vaultId}/items`).send(itemBody()).expect(201)).body;

      await as(bob).get(`/vaults/${vaultId}/changes`).expect(404);
      await as(bob).write("post", `/vaults/${vaultId}/items`).send(itemBody()).expect(404);
      await as(bob).get(`/items/${item.id}`).expect(404);
      await as(bob).write("put", `/items/${item.id}`).send(updateBody(1)).expect(404);
      await as(bob).write("delete", `/items/${item.id}`).send({ baseRevision: 1 }).expect(404);
      // The stranger gets the same answer as for a vault that does not exist.
      await as(bob).get(`/vaults/${randomUUID()}/changes`).expect(404);
    });

    it("requires authentication and a CSRF token", async () => {
      const alice = await userSession("alice@example.com");
      await http().get("/api/v1/vaults").expect(401);
      await http().post("/api/v1/vaults").set("Origin", ORIGIN).send({}).expect(401);
      await http()
        .post("/api/v1/vaults")
        .set("Cookie", alice.cookie)
        .set("Origin", ORIGIN)
        .send({ id: randomUUID(), metaCt: rnd(40), envelope: rnd(100) })
        .expect(403);
    });

    it("rejects reusing a vault or item id", async () => {
      const alice = await userSession("alice@example.com");
      const bob = await userSession("bob@example.com");
      const vaultId = await newVault(alice);
      await as(bob).write("post", "/vaults").send({ id: vaultId, metaCt: rnd(40), envelope: rnd(100) }).expect(409);
      const body = itemBody();
      await as(alice).write("post", `/vaults/${vaultId}/items`).send(body).expect(201);
      await as(alice).write("post", `/vaults/${vaultId}/items`).send(body).expect(409);

      // nor an id another vault uses for the other kind: it would take that folder's or item's place as a share
      const bobVault = await newVault(bob);
      const folderId = randomUUID();
      await as(alice).write("post", `/vaults/${vaultId}/folders`).send({ id: folderId, parentId: null, nameCt: rnd(30) }).expect(201);
      expect((await as(bob).write("post", `/vaults/${bobVault}/items`).send(itemBody({ id: folderId })).expect(409)).body.error.code).toBe("ID_TAKEN");
      expect((await as(bob).write("post", `/vaults/${bobVault}/folders`).send({ id: body.id, parentId: null, nameCt: rnd(30) }).expect(409)).body.error.code).toBe("ID_TAKEN");
    });
  });

  describe("items and revisions", () => {
    it("creates, reads, updates and tombstones with revision tracking", async () => {
      const alice = await userSession("alice@example.com");
      const vaultId = await newVault(alice);
      const created = (await as(alice).write("post", `/vaults/${vaultId}/items`).send(itemBody()).expect(201)).body;
      expect(created.revision).toBe(1);

      const updated = (await as(alice).write("put", `/items/${created.id}`).send(updateBody(1)).expect(200)).body;
      expect(updated.revision).toBe(2);
      expect(updated.seq).toBeGreaterThan(created.seq);
      expect((await as(alice).get(`/items/${created.id}`).expect(200)).body.revision).toBe(2);

      const deleted = (await as(alice).write("delete", `/items/${created.id}`).send({ baseRevision: 2 }).expect(200)).body;
      expect(deleted).toMatchObject({ deleted: true, payloadCt: null, wrappedDek: null, revision: 2 }); // unchanged: the stored ciphertext stays valid for restore
      await as(alice).write("put", `/items/${created.id}`).send(updateBody(2)).expect(404);
    });

    it("rejects a stale write with 409 and returns the current version", async () => {
      const alice = await userSession("alice@example.com");
      const vaultId = await newVault(alice);
      const item = (await as(alice).write("post", `/vaults/${vaultId}/items`).send(itemBody()).expect(201)).body;
      await as(alice).write("put", `/items/${item.id}`).send(updateBody(1)).expect(200);

      const res = await as(alice).write("put", `/items/${item.id}`).send(updateBody(1)).expect(409);
      expect(res.body.error.code).toBe("REVISION_CONFLICT");
      expect(res.body.error.details.revision).toBe(2);
      await as(alice).write("delete", `/items/${item.id}`).send({ baseRevision: 1 }).expect(409);
    });

    it("lets exactly one of many concurrent writers win", async () => {
      const alice = await userSession("alice@example.com");
      const vaultId = await newVault(alice);
      const item = (await as(alice).write("post", `/vaults/${vaultId}/items`).send(itemBody()).expect(201)).body;
      const results = await Promise.all(
        Array.from({ length: 6 }, () => as(alice).write("put", `/items/${item.id}`).send(updateBody(1))),
      );
      expect(results.filter((r) => r.status === 200)).toHaveLength(1);
      expect(results.filter((r) => r.status === 409)).toHaveLength(5);
      expect((await as(alice).get(`/items/${item.id}`)).body.revision).toBe(2);
    });

    it("validates input: size limit, unknown fields, bad ids", async () => {
      const alice = await userSession("alice@example.com");
      const vaultId = await newVault(alice);
      const huge = Buffer.alloc(300 * 1024, 1).toString("base64url");
      await as(alice).write("post", `/vaults/${vaultId}/items`).send(itemBody({ payloadCt: huge })).expect(400);
      await as(alice).write("post", `/vaults/${vaultId}/items`).send(itemBody({ isAdmin: true })).expect(400);
      await as(alice).write("post", `/vaults/${vaultId}/items`).send(itemBody({ id: "not-a-uuid" })).expect(400);
      await as(alice).get("/items/not-a-uuid").expect(400);
    });

    it("accepts a payload near the limit", async () => {
      const alice = await userSession("alice@example.com");
      const vaultId = await newVault(alice);
      const big = Buffer.alloc(200 * 1024, 1).toString("base64url");
      await as(alice).write("post", `/vaults/${vaultId}/items`).send(itemBody({ payloadCt: big })).expect(201);
    });
  });

  describe("change feed", () => {
    it("pages through all changes exactly once and then only new ones", async () => {
      const alice = await userSession("alice@example.com");
      const vaultId = await newVault(alice);
      const folderId = randomUUID();
      await as(alice).write("post", `/vaults/${vaultId}/folders`).send({ id: folderId, nameCt: rnd(30) }).expect(201);
      const ids: string[] = [];
      for (let i = 0; i < 5; i++) {
        const b = itemBody();
        ids.push(b.id);
        await as(alice).write("post", `/vaults/${vaultId}/items`).send(b).expect(201);
      }

      const seen: string[] = [];
      let cursor = 0;
      for (let guard = 0; guard < 10; guard++) {
        const page = (await as(alice).get(`/vaults/${vaultId}/changes?cursor=${cursor}&limit=2`).expect(200)).body;
        seen.push(...page.folders.map((f: { id: string }) => f.id), ...page.items.map((i: { id: string }) => i.id));
        cursor = page.cursor;
        if (!page.hasMore) break;
      }
      expect(seen.sort()).toEqual([folderId, ...ids].sort());

      const extra = itemBody();
      await as(alice).write("post", `/vaults/${vaultId}/items`).send(extra).expect(201);
      const next = (await as(alice).get(`/vaults/${vaultId}/changes?cursor=${cursor}`).expect(200)).body;
      expect(next.items.map((i: { id: string }) => i.id)).toEqual([extra.id]);
      expect(next.hasMore).toBe(false);
    });

    it("reports updates and deletions to a client that already synced", async () => {
      const alice = await userSession("alice@example.com");
      const vaultId = await newVault(alice);
      const item = (await as(alice).write("post", `/vaults/${vaultId}/items`).send(itemBody()).expect(201)).body;
      const first = (await as(alice).get(`/vaults/${vaultId}/changes`)).body;
      await as(alice).write("delete", `/items/${item.id}`).send({ baseRevision: 1 }).expect(200);
      const after = (await as(alice).get(`/vaults/${vaultId}/changes?cursor=${first.cursor}`)).body;
      expect(after.items).toHaveLength(1);
      expect(after.items[0]).toMatchObject({ id: item.id, deleted: true, payloadCt: null });
    });
  });

  describe("folders", () => {
    it("refuses a folder from another vault, deleting a non-empty folder, and cycles", async () => {
      const alice = await userSession("alice@example.com");
      const bob = await userSession("bob@example.com");
      const v1 = await newVault(alice);
      const v2 = await newVault(bob); // everyone has one vault: the "other vault" belongs to someone else
      const f1 = randomUUID();
      const f2 = randomUUID();
      const foreign = randomUUID();
      await as(alice).write("post", `/vaults/${v1}/folders`).send({ id: f1, nameCt: rnd(30) }).expect(201);
      await as(alice).write("post", `/vaults/${v1}/folders`).send({ id: f2, parentId: f1, nameCt: rnd(30) }).expect(201);
      await as(bob).write("post", `/vaults/${v2}/folders`).send({ id: foreign, nameCt: rnd(30) }).expect(201);

      // an item may not point at a folder in a different vault
      await as(alice).write("post", `/vaults/${v1}/items`).send(itemBody({ folderId: foreign })).expect(404);

      // f1 contains f2
      await as(alice).write("delete", `/folders/${f1}`).send({ baseRevision: 1 }).expect(409);
      // moving f1 under its own child would create a loop
      const res = await as(alice).write("put", `/folders/${f1}`).send({ baseRevision: 1, parentId: f2, nameCt: rnd(30) }).expect(409);
      expect(res.body.error.code).toBe("FOLDER_CYCLE");

      await as(alice).write("delete", `/folders/${f2}`).send({ baseRevision: 1 }).expect(200);
      await as(alice).write("delete", `/folders/${f1}`).send({ baseRevision: 1 }).expect(200);
    });
  });

  describe("authorization engine integration", () => {
    it("an explicit DENY blocks even the vault owner", async () => {
      const alice = await userSession("alice@example.com");
      const vaultId = await newVault(alice);
      const item = (await as(alice).write("post", `/vaults/${vaultId}/items`).send(itemBody()).expect(201)).body;
      await prisma.grant.create({
        data: { userId: alice.userId, permission: "item.delete", effect: "DENY", scopeType: "item", scopeId: item.id },
      });
      const res = await as(alice).write("delete", `/items/${item.id}`).send({ baseRevision: 1 }).expect(403);
      expect(res.body.error.code).toBe("PERMISSION_DENIED");
      await as(alice).write("put", `/items/${item.id}`).send(updateBody(1)).expect(200); // other permissions unaffected
    });

    it("a member with only read access can read but not write", async () => {
      const alice = await userSession("alice@example.com");
      const bob = await userSession("bob@example.com");
      const vaultId = await newVault(alice);
      const item = (await as(alice).write("post", `/vaults/${vaultId}/items`).send(itemBody()).expect(201)).body;

      // Bob is a member (has a key envelope) with read-only grants. Real sharing arrives in Phase 6.
      await prisma.keyEnvelope.create({ data: { vaultId, userId: bob.userId, keyVersion: 1, envelope: Buffer.from("x") } });
      await prisma.grant.createMany({
        data: ["vault.read", "item.read"].map((permission) => ({
          userId: bob.userId,
          permission,
          effect: "ALLOW" as const,
          scopeType: "vault",
          scopeId: vaultId,
        })),
      });

      await as(bob).get(`/items/${item.id}`).expect(200);
      await as(bob).get(`/vaults/${vaultId}/changes`).expect(200);
      const denied = await as(bob).write("put", `/items/${item.id}`).send(updateBody(1)).expect(403);
      expect(denied.body.error.code).toBe("PERMISSION_DENIED");
      await as(bob).write("post", `/vaults/${vaultId}/items`).send(itemBody()).expect(403);
      await as(bob).write("delete", `/items/${item.id}`).send({ baseRevision: 1 }).expect(403);
    });

    it("an expired grant gives no access", async () => {
      const alice = await userSession("alice@example.com");
      const bob = await userSession("bob@example.com");
      const vaultId = await newVault(alice);
      await prisma.keyEnvelope.create({ data: { vaultId, userId: bob.userId, keyVersion: 1, envelope: Buffer.from("x") } });
      await prisma.grant.createMany({
        data: ["vault.read", "item.read"].map((permission) => ({
          userId: bob.userId,
          permission,
          effect: "ALLOW" as const,
          scopeType: "vault",
          scopeId: vaultId,
          expiresAt: new Date(Date.now() - 1000),
        })),
      });
      await as(bob).get(`/vaults/${vaultId}/changes`).expect(403);
    });
  });
});
