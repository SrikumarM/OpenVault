import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseEnv } from "node:util";

// @prisma/client auto-loads apps/api/.env (the dev database) when first imported.
// Import it now so our test values are applied afterwards and win.
require("@prisma/client");

// Tests run against the pm_test database and Redis db 1, never the dev data.
// In CI the same variables come from the job environment instead of a file.
const file = resolve(__dirname, "../.env.test");
if (existsSync(file)) Object.assign(process.env, parseEnv(readFileSync(file, "utf8")));

// Setup and restore always need the token: a fresh random one per run unless the file or CI sets one.
process.env.SETUP_TOKEN ||= randomBytes(24).toString("base64url");
