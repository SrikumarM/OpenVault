import "reflect-metadata";
import type { INestApplication } from "@nestjs/common";
import {
  DEFAULT_KDF,
  createAccount,
  createEscrowKey,
  issueRecoveryKey,
  openEscrowedAccountKey,
  recoverAccountKey,
  recoveryAuthKeyFor,
  rewrapForNewPassword,
  sealAccountKeyToEscrow,
  sealOrgName,
  unlockAccount,
  type CreatedAccount,
} from "@pm/crypto";
import request from "supertest";
import { ORIGIN, createApp, resetState, SETUP } from "./helpers";

interface S {
  cookie: string[];
  csrf: string;
  id: string;
  authKey: string;
}

/** Real client-side crypto against the real API. */
describe("organization recovery escrow", () => {
  let app: INestApplication;
  const http = () => request(app.getHttpServer());
  const post = (p: string) => http().post(`/api/v1${p}`).set("Origin", ORIGIN).set(SETUP);
  const as = (s: S) => ({
    get: (p: string) => http().get(`/api/v1${p}`).set("Cookie", s.cookie),
    send: (m: "post" | "delete", p: string) => http()[m](`/api/v1${p}`).set("Cookie", s.cookie).set("Origin", ORIGIN).set("x-csrf-token", s.csrf),
  });
  async function login(email: string, authKey: string): Promise<S> {
    const res = await post("/auth/login").send({ email, authKey }).expect(200);
    return { cookie: res.headers["set-cookie"] as unknown as string[], csrf: res.body.csrfToken, id: res.body.user.id, authKey };
  }
  const stepUp = (s: S) => as(s).send("post", "/auth/step-up").send({ authKey: s.authKey }).expect(204);

  let ownerAcct: CreatedAccount;
  let memberAcct: CreatedAccount;
  let owner: S;
  let member: S;
  let orgId: string;

  beforeAll(async () => {
    app = await createApp();
    ownerAcct = await createAccount("owner password", DEFAULT_KDF);
    memberAcct = await createAccount("member password", DEFAULT_KDF);
  }, 60_000);
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetState(app);
    const orgNameCt = await sealOrgName(ownerAcct.unlocked.accountKey, "Home");
    await post("/setup").send({ email: "owner@example.com", orgNameCt, ...ownerAcct.material }).expect(201);
    owner = await login("owner@example.com", ownerAcct.material.authKey);
    const invite = (await as(owner).send("post", "/invitations").send({ email: "m@example.com" }).expect(201)).body.inviteToken;
    await post("/auth/register").send({ email: "m@example.com", ...memberAcct.material, token: invite }).expect(201);
    member = await login("m@example.com", memberAcct.material.authKey);
    orgId = (await as(owner).get("/escrow").expect(200)).body.orgId;
  }, 60_000);

  it("is off by default, and only a step-up administrator can turn it on", async () => {
    expect((await as(member).get("/escrow").expect(200)).body).toMatchObject({ enabled: false, enrolled: false, publicKey: null });
    const key = await createEscrowKey();
    const body = { publicKey: key.publicKey, fingerprint: key.fingerprint };
    expect((await as(owner).send("post", "/escrow/enable").send(body).expect(403)).body.error.code).toBe("STEP_UP_REQUIRED");
    await stepUp(member);
    await as(member).send("post", "/escrow/enable").send(body).expect(403); // a plain member has no such permission
    await stepUp(owner);
    await as(owner).send("post", "/escrow/enable").send(body).expect(204);
    await as(owner).send("post", "/escrow/enable").send(body).expect(409);

    const status = (await as(member).get("/escrow").expect(200)).body;
    expect(status).toMatchObject({ enabled: true, enrolled: false, publicKey: key.publicKey, fingerprint: key.fingerprint });
    const note = (await as(member).get("/notifications").expect(200)).body.notifications;
    expect(note.map((n: { kind: string }) => n.kind)).toContain("escrow.enabled");
  }, 60_000);

  it("recovers an enrolled member without ever giving the administrator their password", async () => {
    const key = await createEscrowKey();
    await stepUp(owner);
    await as(owner).send("post", "/escrow/enable").send({ publicKey: key.publicKey, fingerprint: key.fingerprint }).expect(204);

    // Not enrolled yet: nothing to recover, and an administrator cannot enrol someone else.
    await as(owner).get(`/escrow/members/${member.id}/envelope`).expect(404);
    const envelope = await sealAccountKeyToEscrow(key.publicKey, memberAcct.unlocked.accountKey, orgId);
    await as(member).send("post", "/escrow/enroll").send({ envelope }).expect(204);
    const listed = (await as(owner).get("/escrow/members").expect(200)).body.members;
    expect(listed).toContainEqual(expect.objectContaining({ email: "m@example.com", enrolled: true }));
    expect(JSON.stringify(listed)).not.toContain(envelope);

    // A member cannot read envelopes; the administrator can only after step-up, and not for themselves.
    await as(member).get(`/escrow/members/${member.id}/envelope`).expect(403);
    await as(owner).get(`/escrow/members/${owner.id}/envelope`).expect(400);
    const fetched = (await as(owner).get(`/escrow/members/${member.id}/envelope`).expect(200)).body;

    // The administrator opens the copy with the offline Escrow Key and issues a fresh Recovery Key.
    const ak = await openEscrowedAccountKey(key.escrowKey, fetched.envelope, fetched.orgId);
    const issued = await issueRecoveryKey(ak);
    await as(owner).send("post", `/escrow/members/${member.id}/recovery`).send({ recoveryEnvelope: issued.recoveryEnvelope, recoveryAuthKey: issued.recoveryAuthKey }).expect(204);

    // The previous Recovery Key no longer works.
    const start = (await post("/auth/recover/start").send({ email: "m@example.com" }).expect(200)).body;
    const oldRk = await recoverAccountKey(memberAcct.recoveryKey, start.recoveryEnvelope).catch(() => null);
    expect(oldRk).toBeNull();

    // The member recovers with the new key and chooses their own password.
    const accountKey = await recoverAccountKey(issued.recoveryKey, start.recoveryEnvelope);
    const next = await rewrapForNewPassword(accountKey, "member's new password", DEFAULT_KDF);
    await post("/auth/recover/complete")
      .send({ email: "m@example.com", recoveryAuthKey: await recoveryAuthKeyFor(issued.recoveryKey), ...next })
      .expect(204);
    const again = await post("/auth/login").send({ email: "m@example.com", authKey: next.authKey }).expect(200);
    const unlocked = await unlockAccount("member's new password", again.body.keys);
    expect(Buffer.from(unlocked.accountKey).equals(Buffer.from(memberAcct.unlocked.accountKey))).toBe(true);

    // The member was told, and every step is in the audit log.
    const notes = (await as(await login("m@example.com", next.authKey)).get("/notifications").expect(200)).body.notifications;
    expect(notes.map((n: { kind: string }) => n.kind)).toEqual(expect.arrayContaining(["escrow.enrolled", "escrow.recovery_issued"]));
    const audit = (await as(owner).get("/audit?action=escrow&limit=50").expect(200)).body.events;
    expect(audit.map((e: { action: string }) => e.action)).toEqual(
      expect.arrayContaining(["escrow.enable", "escrow.enroll", "escrow.envelope_read", "escrow.recovery_issue"]),
    );
  }, 120_000);

  it("lets a member withdraw, and disabling escrow destroys every copy", async () => {
    const key = await createEscrowKey();
    await stepUp(owner);
    await as(owner).send("post", "/escrow/enable").send({ publicKey: key.publicKey, fingerprint: key.fingerprint }).expect(204);
    const envelope = await sealAccountKeyToEscrow(key.publicKey, memberAcct.unlocked.accountKey, orgId);

    await as(member).send("post", "/escrow/enroll").send({ envelope }).expect(204);
    await as(member).send("delete", "/escrow/enroll").expect(204);
    await as(owner).get(`/escrow/members/${member.id}/envelope`).expect(404);

    await as(member).send("post", "/escrow/enroll").send({ envelope }).expect(204);
    await as(owner).send("post", "/escrow/disable").expect(204);
    expect((await as(member).get("/escrow").expect(200)).body).toMatchObject({ enabled: false, enrolled: false });
    await as(member).send("post", "/escrow/enroll").send({ envelope }).expect(409); // cannot enrol while it is off
    await as(owner).get(`/escrow/members/${member.id}/envelope`).expect(404);
  }, 120_000);
});
