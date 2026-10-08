/** @type {import('jest').Config} */
module.exports = {
  testEnvironment: "node",
  transform: { "^.+\\.ts$": ["ts-jest", { tsconfig: "tsconfig.json" }] },
  testRegex: ".*\\.(spec|e2e-spec)\\.ts$",
  setupFiles: ["<rootDir>/test/env.ts"],
  moduleFileExtensions: ["ts", "js", "json"],
};
