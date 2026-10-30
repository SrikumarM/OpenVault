import { defineConfig } from "vitest/config";

export default defineConfig({ test: { include: ["src/**/*.test.ts", "server.test.mjs"], exclude: ["e2e/**", "node_modules/**"] } });
