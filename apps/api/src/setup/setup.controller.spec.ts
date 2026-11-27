import { randomUUID } from "node:crypto";
import { ConflictException, ForbiddenException, Logger, NotFoundException } from "@nestjs/common";
import type { Request } from "express";
import type { AppConfig } from "../common/config";
import { SetupController } from "./setup.controller";

/** The setup token is required in every mode: configured, or made at start-up and printed once. */

const req = (token?: string) => ({ ip: "127.0.0.1", headers: token === undefined ? {} : { "x-setup-token": token } }) as unknown as Request;

function controller(config: Partial<AppConfig>, setupCompleted = false) {
  const prisma = { instanceSettings: { findUnique: jest.fn(async () => ({ setupCompleted })) } };
  const redis = { allow: jest.fn(async () => true) };
  const c = new SetupController(prisma as never, redis as never, {} as never, {} as never, {} as never, config as AppConfig);
  return { c, prisma };
}

/** Runs start-up and returns what was printed. */
async function printed(c: SetupController): Promise<string[]> {
  const warn = jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
  try {
    await c.onApplicationBootstrap();
    return warn.mock.calls.map((a) => String(a[0]));
  } finally {
    warn.mockRestore();
  }
}

const refused = (p: Promise<unknown>) => expect(p).rejects.toBeInstanceOf(ForbiddenException);

describe("setup token", () => {
  it.each(["development", "test", "production"] as const)("is required with NODE_ENV=%s and no SETUP_TOKEN", async (NODE_ENV) => {
    const { c } = controller({ NODE_ENV });
    await refused(c.restore({ uploadId: "x" } as never, req()));
    await refused(c.restore({ uploadId: "x" } as never, req("")));
    await refused(c.startUpload(req("wrong-token-wrong-token")));
  });

  it("without SETUP_TOKEN, prints a random token once at start and accepts only that", async () => {
    const { c } = controller({ NODE_ENV: "test" }, false);
    const lines = await printed(c);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/needs this setup token/);
    const token = lines[0]!.match(/token: (\S+)/)![1]!;
    expect(token.length).toBeGreaterThanOrEqual(32);
    await refused(c.restore({ uploadId: "x" } as never, req(token + "x")));
    // past the token check: refused only because no such upload exists
    await expect(c.restore({ uploadId: randomUUID() } as never, req(token))).rejects.toBeInstanceOf(NotFoundException);
    // another start makes another token
    const again = controller({ NODE_ENV: "test" }, false).c;
    expect((await printed(again))[0]).not.toContain(token);
  });

  it("is not printed once setup is completed, nor when SETUP_TOKEN is configured", async () => {
    expect(await printed(controller({ NODE_ENV: "development" }, true).c)).toEqual([]);
    const { c, prisma } = controller({ NODE_ENV: "development", SETUP_TOKEN: "configured-token-0123456789" });
    expect(await printed(c)).toEqual([]);
    expect(prisma.instanceSettings.findUnique).not.toHaveBeenCalled();
  });

  it("accepts the configured SETUP_TOKEN and refuses anything else", async () => {
    const { c } = controller({ NODE_ENV: "test", SETUP_TOKEN: "configured-token-0123456789" }, true);
    await refused(c.restore({ uploadId: "x" } as never, req()));
    await refused(c.restore({ uploadId: "x" } as never, req("configured-token-012345678x")));
    await expect(c.restore({ uploadId: "x" } as never, req("configured-token-0123456789"))).rejects.toBeInstanceOf(ConflictException);
  });
});
