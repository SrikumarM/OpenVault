import "reflect-metadata";
import type { INestApplication } from "@nestjs/common";
import { hash } from "@node-rs/argon2";
import request from "supertest";
import { PrismaService } from "../src/common/prisma.service";
import { ORIGIN, createApp, keyMaterial, resetState, rnd, SETUP } from "./helpers";

interface Session {
  userId: string;
  email: string;
  cookie: string[];
  csrf: string;
  authKey: string;
}

/** A session that ended says why to whoever still holds its cookie, so the sign-in screen is not silent about it. */
describe("why a session ended", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let orgId: string;
  const http = () => request(app.getHttpServer());
  const post = (p: string) => http().post(`/api/v1${p}`).set("Origin", ORIGIN).set(SETUP);

  async function login(email: string, authKey: string): Promise<Session> {
    const res = await post("/auth/login").send({ email, authKey }).expect(200);
    return { userId: res.body.user.id, email, cookie: res.headers["set-cookie"] as unknown as string[], csrf: res.body.csrfToken, authKey };
  }
  const as = (s: Session) => ({
    get: (p: string) => http().get(`/api/v1${p}`).set("Cookie", s.cookie),
    write: (method: "post" | "put" | "delete", p: string) => http()[method](`/api/v1${p}`).set("Cookie", s.cookie).set("Origin", ORIGIN).set("x-csrf-token", s.csrf),
  });
  const confirm = (s: Session) => as(s).write("post", "/auth/step-up").send({ authKey: s.authKey }).expect(204);
  async function member(email: string): Promise<Session> {
    const authKey = rnd(32);
    const user = await prisma.user.create({ data: { email, status: "ACTIVE", authHash: await hash(authKey) } });
    await prisma.membership.create({ data: { orgId, userId: user.id } });
    return login(email, authKey);
  }
  /** What the server says to a cookie that no longer works. */
  const ended = async (s: Session) => {
    const res = await as(s).get("/auth/me").expect(401);
    expect(res.body.error.code).toBe("UNAUTHENTICATED");
    return res.body.error.details?.reason ?? null;
  };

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
    const km = keyMaterial("owner@example.com");
    await post("/setup").send(km).expect(201);
    owner = await login(km.email, km.authKey);
    orgId = (await prisma.organization.findFirstOrThrow()).id;
  });

  it("names who or what ended it", async () => {
    const bob = await member("bob@example.com");
    await confirm(owner);
    await as(owner).write("post", `/admin/users/${bob.userId}/sessions/revoke`).expect(200);
    expect(await ended(bob)).toBe("admin");

    const again = await login(bob.email, bob.authKey);
    await as(again).write("post", "/auth/logout").expect(204);
    expect(await ended(again)).toBe("signed_out");

    // ended from another of their own sessions
    const laptop = await login(bob.email, bob.authKey);
    const phone = await login(bob.email, bob.authKey);
    await confirm(laptop);
    await as(laptop).write("post", "/auth/sessions/revoke-others").expect(200);
    expect(await ended(phone)).toBe("ended_by_you");

    await confirm(owner);
    await as(owner).write("post", `/admin/users/${bob.userId}/suspend`).expect(204);
    expect(await ended(laptop)).toBe("suspended");
  });

  it("time limits: past its 12 hours, or idle too long", async () => {
    const bob = await member("bob@example.com");
    await prisma.session.updateMany({ where: { userId: bob.userId }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect(await ended(bob)).toBe("expired");

    const again = await login(bob.email, bob.authKey);
    await prisma.session.updateMany({ where: { userId: bob.userId, revokedAt: null, expiresAt: { gt: new Date() } }, data: { lastSeenAt: new Date(Date.now() - 24 * 60 * 60 * 1000) } });
    expect(await ended(again)).toBe("idle");
    expect(await ended(again)).toBe("idle"); // and it stays so
  });

  it("tells a stranger's token nothing", async () => {
    const stranger = { ...owner, cookie: [`pm_session=${rnd(32)}`] };
    expect(await ended(stranger)).toBeNull();
    await http().get("/api/v1/auth/me").expect(401).expect((r) => expect(r.body.error.details).toBeUndefined());
  });
});
