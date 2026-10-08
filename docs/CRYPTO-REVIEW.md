# Cryptography review brief

**Status: not independently reviewed.** Nobody outside this project has examined this design or code. This page is the package for someone who is willing to: what exists, where it lives, what we assume, and where we are least sure. Nothing here is a claim that the design is secure. It is a map for finding out.

The normative description is [CRYPTOGRAPHY.md](CRYPTOGRAPHY.md). The threat model is [THREAT-MODEL.md](THREAT-MODEL.md).

## Scope

All client-side cryptography lives in `packages/crypto/src` (about 800 lines excluding tests). The server (`apps/api`) never holds a key that opens user data, so the review question is mostly "can the server, or an attacker holding the database, learn plaintext or forge access?" plus a few server-side checks listed at the end.

| Area | File | What to look at |
|---|---|---|
| AEAD wrapper | `aead.ts` | AES-256-GCM through WebCrypto, random 96-bit nonces, AAD format `1\|A256GCM\|kid\|resourceType\|resourceId\|fieldId\|revision`, rejection of `\|` in fields |
| KDF | `kdf.ts` | Argon2id (hash-wasm), defaults m=64 MiB, t=3, p=1; HKDF-SHA-256 with `pm/auth/v1`, `pm/kek/v1`, `pm/recovery-auth/v1` |
| Accounts | `account.ts` | Master Key → Auth Key + KEK; random Account Key (AK) wrapped by KEK; Recovery Key wrapping a second copy of AK; passkey PRF envelope |
| Asymmetric | `asymmetric.ts` | ECDH P-256 ephemeral-static sealing: `ephPub(65) ‖ nonce(12) ‖ ct‖tag`, HKDF info `pm/envelope/v1`, salt = `ephPub ‖ recipientPub` |
| Vaults and items | `vault.ts` | Per-vault key sealed to each member; per-item DEK, fresh per revision, wrapped by the vault key; vault key rotation; attachments (file key per file, wrapped by the vault key) |
| Escrow | `escrow.ts` | Member AK sealed to an organization Escrow Key; issuing a fresh Recovery Key |
| Export | `portable.ts` | Password-protected export: Argon2id + AES-256-GCM, independent of the account |
| Generator | `generator.ts` | `randomInt` rejection sampling, character class guarantees |

Tests: `packages/crypto/src/crypto.test.ts` and `vault.test.ts` (37 tests; run with `pnpm --filter @pm/crypto test`). They are behavioural tests, not published known-answer vectors. Writing KATs for HKDF labels and the envelope format is a useful first contribution.

## Key hierarchy

```
master password ──Argon2id(salt, params)──▶ Master Key (never leaves the client)
   ├─HKDF "pm/auth/v1"─▶ Auth Key   → sent to the server, which stores Argon2id(AuthKey)
   └─HKDF "pm/kek/v1" ─▶ KEK        → wraps Account Key (AK)

AK (random 256-bit)
   ├─ wraps the ECDH P-256 private key
   ├─ also wrapped by Recovery Key (random 256-bit, shown once)
   ├─ optionally sealed to the org Escrow public key (opt-in)
   └─ optionally wrapped by HKDF(WebAuthn PRF output) per passkey (opt-in)

vault key (random)  ── sealed to each member's ECDH public key (key envelope)
   ├─ wraps item DEKs (fresh DEK per item revision)
   └─ wraps attachment file keys
```

## What we are least sure about

1. **Auth Key and KEK from one Master Key.** Both come from HKDF of the same Argon2id output with different info strings. The server sees only the Auth Key (and stores a slow hash of it). Is separation by HKDF label sufficient, and is Argon2id parameter choice (64 MiB, t=3) appropriate for browsers on weak devices?
2. **Public-key envelope construction.** Ephemeral ECDH P-256, HKDF, AES-GCM, with AAD binding the resource. There is no sender authentication: any holder of a recipient's public key can create an envelope for them. We rely on the server and authorization to prevent a stranger being given a vault, and on fingerprint comparison to prevent public-key substitution. Is that acceptable, or should envelopes be authenticated (for example HPKE auth mode)?
3. **Nonce handling.** Random 96-bit nonces per encryption under long-lived keys (a vault key encrypts many items). With a fresh DEK per item revision the per-key message count is small, but the vault key wraps many DEKs and attachment keys. Is the bound comfortable?
4. **Key rotation.** Removing a member rotates the vault key and re-wraps every DEK and attachment key. Previously downloaded ciphertext under the old key stays readable by the removed member by design. Is the rotation protocol free of states where an old key is still accepted?
5. **Escrow.** The server chooses which public key members seal to. Substitution is detectable only by comparing a fingerprint out of band. No threshold or multi-party control. A holder of the Escrow Key can take over enrolled accounts by issuing a Recovery Key.
6. **Passkey PRF.** The PRF salt is stored server-side and the output is stretched with HKDF only (the PRF output is already 256-bit uniform, so no stretching is needed). The envelope is bound to the credential id through AAD. Browsers differ in when the PRF is evaluated (creation vs. a later get). The server cannot verify that an envelope contains the right Account Key; a user who uploads a wrong one only locks themselves out of passkey sign-in.
7. **Unicode and encodings.** The password is NFKC-normalized inside `deriveMasterKey`, which the login, export and password-change paths all use, so no caller has to remember. Is NFKC the right choice (versus no normalization), given it can map distinct strings to one password?
8. **Web delivery.** The server that stores the ciphertext also serves the JavaScript that decrypts it. This is the usual caveat of web password managers and is out of reach for this review, but a reviewer's view on the CSP and subresource handling in `apps/web` is welcome.

## Server-side checks worth reviewing

| Where | Question |
|---|---|
| `apps/api/src/auth/auth.controller.ts` | Login does not reveal whether an email exists (fake salt in prelogin, dummy hash verify, same errors). Rate limits are fixed windows in Redis. |
| `apps/api/src/auth/auth.controller.ts` recover | The Recovery Key proof is a one-way derivation verified against an Argon2id hash. |
| `apps/api/src/auth/passkeys.ts` | Challenges are single use (`GETDEL`), user verification is required for sign-in, credentials are bound to the origin and RP id. |
| `apps/api/src/auth/escrow.controller.ts` | Critical permissions require a fresh step-up even for reads; an administrator cannot enrol another member or recover themselves. |
| `apps/api/src/access/access.service.ts`, `packages/authorization` | Explicit deny beats allow beats default deny; non-members get 404, members without the permission get 403. |
| `apps/api/src/audit/audit.service.ts` | HMAC hash chain, purge anchors, forwarding signatures (HMAC-SHA-256 over the body). |
| `apps/api/src/mail/mail.service.ts` | Mail carries no tokens except invitation links, no item names, and credentials are not logged. |

## How to run it

```
corepack enable
pnpm install
pnpm --filter @pm/crypto test         # 37 crypto tests
pnpm --filter @pm/authorization test  # authorization engine
```

API and browser tests need PostgreSQL and Redis, see [CONTRIBUTING.md](../CONTRIBUTING.md).

## Reporting

Send findings as described in [SECURITY.md](../SECURITY.md). A written review, a list of issues, known-answer test vectors, or "this is fine, and here is why" are all useful. We will record the reviewer, the commit reviewed and the outcome at the bottom of this page.

## Review log

| Date | Reviewer | Commit | Outcome |
|---|---|---|---|
| none yet | | | |
