import { randomBytes } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig } from "@playwright/test";

/** Runs the real API (against the *_test database) and the real web app, then drives a browser. */
function testEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  const file = resolve(__dirname, "../api/.env.test");
  if (existsSync(file)) {
    for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
      const m = line.match(/^([A-Z_]+)=(.*)$/);
      if (m) out[m[1]!] = m[2]!;
    }
  }
  // CI provides these through the environment instead of a file.
  for (const k of ["DATABASE_URL", "REDIS_URL", "AUDIT_HMAC_KEY"]) if (process.env[k]) out[k] = process.env[k]!;
  return out;
}

const API_PORT = 4100;
const WEB_PORT = 3100;
// Two-step verification is required here (as in production), so the screens include setting it up at sign-up.
// First-run setup needs a token: a fresh one per run, kept in process.env so the test workers (which load this file
// again) fill in the same one the API was given.
process.env.SETUP_TOKEN ||= randomBytes(24).toString("base64url");
const env = { ...testEnv(), NODE_ENV: "test", PORT: String(API_PORT), WEB_ORIGIN: `http://localhost:${WEB_PORT}`, MFA_REQUIRED: "true", SETUP_TOKEN: process.env.SETUP_TOKEN };

export default defineConfig({
  testDir: "./e2e-screens",
  timeout: 120_000,
  expect: { timeout: 20_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [["list"]],
  globalSetup: "./e2e/global-setup.ts",
  // The suites were written to start in the vault after sign-in; the app's own default start page is Overview (ADR-015).
  use: {
    baseURL: `http://localhost:${WEB_PORT}`,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    storageState: { cookies: [], origins: [{ origin: `http://localhost:${WEB_PORT}`, localStorage: [{ name: "pm.landing", value: "/vault" }] }] },
  },
  webServer: [
    {
      command: "corepack pnpm --dir ../api exec tsc -p tsconfig.build.json && node ../api/dist/main.js",
      url: `http://localhost:${API_PORT}/api/v1/health`,
      env,
      reuseExistingServer: false,
      timeout: 120_000,
    },
    {
      command: `corepack pnpm exec next dev -p ${WEB_PORT}`,
      url: `http://localhost:${WEB_PORT}/login`,
      env: { API_ORIGIN: `http://localhost:${API_PORT}`, PM_DEV_KEEP_PAGES: "1" },
      reuseExistingServer: false,
      timeout: 180_000,
    },
  ],
});
