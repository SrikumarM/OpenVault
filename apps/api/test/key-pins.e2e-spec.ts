import "reflect-metadata";
import { createHash, randomUUID } from "node:crypto";
import type { INestApplication } from "@nestjs/common";
import { hash } from "@node-rs/argon2";
import request from "supertest";
import { PrismaService } from "../src/common/prisma.service";
import { ORIGIN, createApp, keyMaterial, resetState, rnd, SETUP } from "./helpers";

interface Session {
  userId: string;
  cookie: string[];
  csrf: string;
}

const fp = (publicKey: string) => createHash("sha256").update(Buffer.from(publicKey, "base64url")).digest("base64url");
/** Key material whose fingerprint is the key's own (the server now refuses any other). */
const consistent = (email: string) => {
  const km = keyMaterial(email);
  return { ...km, publicKeyFingerprint: fp(km.publicKey) };
};

/**
 * F3 to F6: the server must not be able to make a browser trust a swapped key. Fingerprints it is given are checked
 * against the key itself, and the fingerprints a person checked are kept encrypted under their Account Key.
 */
describe("key pins and key fingerprints", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let orgId: string;
  const http = () => request(app.getHttpServer());
  const as = (s: Session) => ({
    get: (p: string) => http().get(`/api/v1${p}`).set("Cookie", s.cookie),
    write: (method: "post" | "put", p: string) => http()[method](`/api/v1${p}`).set("Cookie", s.cookie).set("Origin", ORIGIN).set("x-csrf-token", s.csrf),
  });
  async function member(email: string): Promise<Session & { publicKey: string }> {
    const authKey = rnd(32);
    const publicKey = rnd(65);
    const user = await prisma.user.create({ data: { email, status: "ACTIVE", authHash: await hash(authKey), publicKey: Buffer.from(publicKey, "base64url"), publicKeyFingerprint: fp(publicKey) } });
    await prisma.membership.create({ data: { orgId, userId: user.id } });
    const res = await http().post("/api/v1/auth/login").set("Origin", ORIGIN).send({ email, authKey }).expect(200);
    return { userId: user.id, cookie: res.headers["set-cookie"] as unknown as string[], csrf: res.body.csrfToken, publicKey };
  }

  let owner: Session;
  beforeAll(async () => {
    app = await createApp();
    prisma = app.get(PrismaService);
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetState(app);
    const km = consistent("owner@example.com");
    await http().post("/api/v1/setup").set("Origin", ORIGIN).set(SETUP).send(km).expect(201);
    const res = await http().post("/api/v1/auth/login").set("Origin", ORIGIN).send({ email: km.email, authKey: km.authKey }).expect(200);
    owner = { userId: res.body.user.id, cookie: res.headers["set-cookie"] as unknown as string[], csrf: res.body.csrfToken };
    orgId = (await prisma.organization.findFirstOrThrow()).id;
  });

  it("refuses key material whose fingerprint is not the key's", async () => {
    await resetState(app);
    const km = keyMaterial("owner@example.com");
    const res = await http().post("/api/v1/setup").set("Origin", ORIGIN).set(SETUP).send({ ...km, publicKeyFingerprint: fp(rnd(65)) }).expect(400);
    expect(res.body.error.code).toBe("VALIDATION_FAILED");
  });

  it("keeps each person's own pins, opaque, and only theirs", async () => {
    const bob = await member("bob@example.com");
    expect((await as(bob).get("/account/key-pins").expect(200)).body).toEqual({ keyPinsCt: null });
    const blob = rnd(200);
    await as(bob).write("put", "/account/key-pins").send({ keyPinsCt: blob }).expect(204);
    expect((await as(bob).get("/account/key-pins").expect(200)).body).toEqual({ keyPinsCt: blob });
    // someone else's are not theirs to see or change
    expect((await as(owner).get("/account/key-pins").expect(200)).body).toEqual({ keyPinsCt: null });
    await as(owner).write("put", "/account/key-pins").send({ keyPinsCt: rnd(100), userId: bob.userId }).expect(400);
    expect((await as(bob).get("/account/key-pins").expect(200)).body).toEqual({ keyPinsCt: blob });
    // size-capped, base64url only, and signed in only
    await as(bob).write("put", "/account/key-pins").send({ keyPinsCt: rnd(129 * 1024) }).expect(400);
    await as(bob).write("put", "/account/key-pins").send({ keyPinsCt: "not base64url!" }).expect(400);
    await http().get("/api/v1/account/key-pins").expect(401);
    expect(await prisma.auditEvent.count({ where: { action: "account.key_pins_update", actorId: bob.userId } })).toBe(1);
  });

  it("checks a recipient's fingerprint against their key, not the stored label", async () => {
    const bob = await member("bob@example.com");
    // a label rewritten to look familiar no longer passes for the key behind it
    await prisma.user.update({ where: { id: bob.userId }, data: { publicKeyFingerprint: "swapped-label-0000000000" } });
    const vaultId = randomUUID();
    await as(owner).write("post", "/vaults").send({ id: vaultId, metaCt: rnd(40), envelope: rnd(100) }).expect(201);
    const share = (publicKeyFingerprint: string) =>
      as(owner).write("post", `/vaults/${vaultId}/members`).send({ userId: bob.userId, keyVersion: 1, envelope: rnd(100), publicKeyFingerprint, permissions: ["vault.read", "item.read"] });
    expect((await share("swapped-label-0000000000")).status).toBe(409);
    expect((await share(fp(bob.publicKey))).status).toBe(201);
  });
});
