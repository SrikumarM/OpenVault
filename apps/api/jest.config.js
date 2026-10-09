/** @type {import('jest').Config} */
module.exports = {
  testEnvironment: "node",
  transform: { "^.+\\.ts$": ["ts-jest", { tsconfig: "tsconfig.json" }] },
  testRegex: ".*\\.(spec|e2e-spec)\\.ts$",
  setupFiles: ["<rootDir>/test/env.ts"],
  // Argon2 and app start-up are slow on a busy machine; 5 s was too tight for hooks.
  testTimeout: 30_000,
  moduleFileExtensions: ["ts", "js", "json"],
};
