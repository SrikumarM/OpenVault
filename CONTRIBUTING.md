# Contributing

Thanks for helping. This is a security product, so changes are held to a higher bar than usual.

## Setup

```bash
corepack enable   # puts pnpm on PATH; Turborepo needs it (without it, `pnpm test` at the root fails with "Unable to find package manager binary")
pnpm install
cd deploy && cp .env.example .env   # fill in the passwords, then:
docker compose -f docker-compose.yml -f docker-compose.dev.yml up -d postgres redis
cd ../apps/api && cp .env.example .env && pnpm prisma:generate && pnpm exec prisma migrate deploy
```

Run `pnpm --filter @pm/crypto build` (and `validation`, `authorization`) after changing those
packages; the API and web consume their `dist` output.

## Rules

- Tests accompany every change. API tests run against a separate `pm_test` database and refuse to run
  against any database whose name does not end in `_test`.
- Never log, store, or send a master password, key, or plaintext item data. Server code handles
  ciphertext only.
- New permissions go through `packages/authorization` and `docs/AUTHORIZATION.md` first.
- The API contract is the shared Zod schemas in `packages/validation` plus `docs/API.md`. Update both.
- Cryptographic changes need a note in `docs/CRYPTOGRAPHY.md` and new test vectors.
- Do not edit `Project_Readmen.md`; it is the original requirements text.

## Pull requests

Keep them focused, describe the security impact (even "none"), and make sure `typecheck` and `test`
pass. By contributing you agree your work is licensed under Apache-2.0.
