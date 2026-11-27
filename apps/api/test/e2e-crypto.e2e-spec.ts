import "reflect-metadata";
import type { INestApplication } from "@nestjs/common";
import { createAccount, deriveLoginAuthKey, sealOrgName, unlockAccount, DEFAULT_KDF } from "@pm/crypto";
import request from "supertest";
import { ORIGIN, createApp, resetState, SETUP } from "./helpers";

/** Real client-side crypto against the real API: the server must accept the material and never be able to unlock it. */
describe("client crypto <-> API", () => {
  let app: INestApplication;
  beforeAll(async () => {
    app = await createApp();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetState(app);
  });

  it("setup, prelogin, login and unlock work end to end with production KDF parameters", async () => {
    const email = "owner@example.com";
    const password = "correct horse battery staple";
    const http = () => request(app.getHttpServer());
    const post = (p: string) => http().post(`/api/v1${p}`).set("Origin", ORIGIN).set(SETUP);

    const acct = await createAccount(password, DEFAULT_KDF);
    const orgNameCt = await sealOrgName(acct.unlocked.accountKey, "Home");
    await post("/setup").send({ email, orgNameCt, ...acct.material }).expect(201);

    // A fresh device only knows email + password.
    const pre = (await post("/auth/prelogin").send({ email }).expect(200)).body;
    expect(pre.kdfParams).toEqual(DEFAULT_KDF);
    const authKey = await deriveLoginAuthKey(password, pre.kdfSalt, pre.kdfParams);
    const login = await post("/auth/login").send({ email, authKey }).expect(200);

    const unlocked = await unlockAccount(password, login.body.keys);
    expect(Buffer.from(unlocked.accountKey).equals(Buffer.from(acct.unlocked.accountKey))).toBe(true);

    // A wrong password derives a different auth key, so the server rejects it before any blobs are returned.
    const wrongKey = await deriveLoginAuthKey("wrong password", pre.kdfSalt, pre.kdfParams);
    await post("/auth/login").send({ email, authKey: wrongKey }).expect(401);
  }, 60_000);
});
