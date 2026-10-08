import "reflect-metadata";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { AppModule } from "../src/app.module";
import { configureApp } from "../src/bootstrap";
import { loadConfig } from "../src/common/config";
describe("API pipeline", () => {
  let app: INestApplication;

  beforeAll(async () => {
    const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = mod.createNestApplication();
    configureApp(app);
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it("GET /api/v1/health returns ok", async () => {
    const res = await request(app.getHttpServer()).get("/api/v1/health").expect(200);
    expect(res.body).toEqual({ status: "ok" });
  });

  it("sets security headers and a server-generated request id", async () => {
    const res = await request(app.getHttpServer())
      .get("/api/v1/health")
      .set("x-request-id", "attacker-chosen");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["x-powered-by"]).toBeUndefined();
    expect(res.headers["x-request-id"]).not.toBe("attacker-chosen");
  });
});

describe("loadConfig", () => {
  const valid = {
    DATABASE_URL: "postgresql://u:p@localhost:5432/pm",
    REDIS_URL: "redis://localhost:6379",
    WEB_ORIGIN: "http://localhost:3000",
    AUDIT_HMAC_KEY: "x".repeat(32),
  };

  it("requires a setup token in production", () => {
    expect(() => loadConfig({ ...valid, NODE_ENV: "production" })).toThrow(/SETUP_TOKEN/);
    expect(loadConfig({ ...valid, NODE_ENV: "production", SETUP_TOKEN: "y".repeat(16) }).SETUP_TOKEN).toBeDefined();
  });

  it("accepts a valid environment", () => {
    expect(loadConfig(valid).PORT).toBe(4000);
  });

  it("rejects a missing variable without echoing secret values", () => {
    expect(() => loadConfig({ ...valid, DATABASE_URL: undefined })).toThrow(/DATABASE_URL/);
    expect(() => loadConfig({ ...valid, REDIS_URL: "not-a-url" })).not.toThrow(/not-a-url/);
  });
});
