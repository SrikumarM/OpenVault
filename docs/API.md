# API

Status: **Draft (Phase 0/1).**

## Contract

There is no OpenAPI or Swagger tooling in this project. The contract lives in two places that cannot silently diverge:

1. **Shared Zod schemas** in `packages/validation` define every request and response body. The API validates input against them. The web app and other clients import the same schemas and types, so a breaking change fails compilation on both sides.
2. **This document** lists every endpoint with its auth, required permission, errors and rate limit. A pull request that adds or changes an endpoint must update it.

`packages/api-client` is a small typed `fetch` wrapper built on those schemas (CSRF header, error mapping). Contract tests in the API (Supertest) assert status codes, response shapes and error codes per endpoint.

## Conventions

- Base path `/api/v1`. Breaking changes get a new version prefix.
- Cookie session (`pm_session`) plus a CSRF token on state-changing requests (`ARCHITECTURE.md` §5).
- JSON only. Request bodies are validated with Zod; unknown fields are rejected.
- Errors use one shape: `{ "error": { "code": "...", "message": "...", "requestId": "..." } }`. Messages never include secrets, stack traces or internal IDs.
- Every response carries a server-generated `x-request-id`.
- Lists are cursor-paginated. Sync endpoints follow `SYNC.md`.
- Ciphertext fields are base64url strings in JSON.

## Endpoint reference

Each entry lists: method and path, auth, permission, request, response, errors, rate limit.

| Area | Endpoints (planned) | Phase |
|---|---|---|
| Health | `GET /health` (public, liveness only, returns `{ "status": "ok" }`) | 1 (done) |
| Setup | `GET /setup/status` (public), `POST /setup` (first owner, once; `x-setup-token` header when `SETUP_TOKEN` is set, mandatory in production) | 2 (done) |
| Auth | `POST /auth/prelogin`, `POST /auth/login`, `GET /auth/me` (returns the CSRF token, so a reloaded page can write again), `GET /auth/keys` (key blobs for unlock after reload), `POST /auth/logout` | 2 (done) |
| Auth (security) | `POST /auth/step-up` (re-enter password, 300 s window), `POST /auth/password/change` (re-wraps the Account Key, revokes all sessions), `POST /auth/recover/start`, `POST /auth/recover/complete` (needs proof of the Recovery Key) | 2 (done) |
| Registration | `GET /auth/registration` (public: is open registration on), `POST /auth/register` (invite token or open) | 2 (done) |
| Sessions, devices | `GET/DELETE /sessions`, `GET/DELETE /devices` | 2 |
| Users, invitations | `POST /users` (admin-created), `POST /invitations` (both done; return a one-time link token), `GET /users/lookup` (see Sharing) | 2 |
| Settings | `GET/PUT /settings/registration` (step-up required) | 2 (done) |
| Vaults | `POST /vaults`, `GET /vaults`, `GET /vaults/:id/changes?cursor&limit` | 4 (done) |
| Items | `POST /vaults/:id/items`, `GET/PUT/DELETE /items/:id` (PUT/DELETE carry `baseRevision`) | 4 (done) |
| Folders | `POST /vaults/:id/folders`, `PUT/DELETE /folders/:id` | 4 (done) |
| Sharing | `GET /users/lookup?email` (colleagues only, rate limited), `GET/POST /vaults/:id/members` (envelope + permissions + optional expiry; fingerprint must match), `DELETE /vaults/:id/members/:userId` (returns `rotationRequired`), `POST /vaults/:id/rotate` (new key version, re-wrapped item keys and folder names, envelopes for exactly the remaining members), `GET/POST /vaults/:id/pending-shares` (recipient not activated yet) | 6 (done) |
| Authorization | `GET /authz/permissions`, `GET /authz/members`, `GET /authz/grants?userId`, `POST /authz/grants` (step-up; `ALLOW` of vault-content permissions is refused with `USE_SHARING`; you cannot grant what you do not hold), `DELETE /authz/grants/:id` (step-up), `POST /authz/simulate` (decision plus rule trace) | 7 (done) |
| Audit | `GET /audit?before&action&outcome&limit` (newest first), `GET /audit/verify`, `GET /audit/export` (CSV, formula-safe) | 9 (done) |
| Two-step | `GET /auth/mfa`, `POST /auth/mfa/setup` (step-up), `POST /auth/mfa/enable` (returns backup codes once), `POST /auth/mfa/disable`; login then needs `totp` (code or backup code), else `401 MFA_REQUIRED` | 8 (done) |
| Attachments | `GET /vaults/:id/attachments` (for key rotation), `GET/POST /items/:id/attachments` (metadata: `id`, `metaCt`, `wrappedKey`, `keyVersion`, encrypted `size`), `PUT /attachments/:id/content` (raw `application/octet-stream`, write-once, size must match), `GET /attachments/:id/content`, `DELETE /attachments/:id`. At most 20 per item and 5 MiB of plaintext each. `item.update` writes, `item.read` reads. | 10 (done) |
| Notifications | `GET /notifications?unread=1&limit`, `POST /notifications/:id/read`, `POST /notifications/read-all` (in-app only) | 10 (done) |
| Passkeys | `GET /auth/passkeys`, `POST /auth/passkeys/register/options` and `/register/verify` (step-up), `DELETE /auth/passkeys/:id` (step-up), `POST /auth/passkeys/options` (email + authKey, returns a challenge); login then accepts `passkey` instead of `totp`. `401 MFA_REQUIRED` carries `details.methods`. `register/options` takes `{ signIn: true }` (user verification required) and `register/verify` takes `prf: { salt, envelope }` to make a passkey able to sign in on its own. | 10 (done) |
| Passkey sign-in | `POST /auth/passkeys/login/options` `{ email }` returns `{ challengeId, options, prfSalts }` (same shape for unknown emails), `POST /auth/passkeys/login` `{ challengeId, response }` returns the login response plus `passkey: { credentialId, envelope }`. Needs a passkey registered with PRF; user verification is required. | 11 (done) |
| Recovery escrow | `GET /escrow` (any member: state, key fingerprint, own enrolment), `POST /escrow/enable` and `/disable` (`escrow.manage`, step-up), `POST /escrow/enroll` and `DELETE /escrow/enroll` (the member only), `GET /escrow/members`, `GET /escrow/members/:id/envelope`, `POST /escrow/members/:id/recovery` (`escrow.recover_member`, step-up; not for yourself) | 11 (done) |
| Audit housekeeping | `GET/POST /audit/retention` (`{ days: 30..3650 \| null }`; `logs.manage_retention`, step-up), `POST /audit/purge`, `POST /audit/forward` | 10 (done) |
| Transfers | `POST /vaults/:id/transfers` (client reports import/export; server checks permission and audits) | 9 (done) |

Detailed per-endpoint entries are added in the phase that implements them. Only implemented endpoints are marked done.

## Implemented behaviour

- **State-changing requests** (POST/PUT/PATCH/DELETE) must carry `Origin` equal to `WEB_ORIGIN`, otherwise `403 ORIGIN_INVALID`.
- **Authenticated state-changing requests** also need the `x-csrf-token` returned by login, otherwise `403 CSRF_INVALID`.
- **Login** is rate limited per IP (30/min) and per account (8 per 5 min), returning `429 RATE_LIMITED`. Unknown account and wrong credentials give the same `401 INVALID_CREDENTIALS`.
- **Prelogin** returns a stable fake salt for unknown emails so account existence is not revealed.
- **Setup** is atomic: concurrent requests produce exactly one `201`; the rest get `409 SETUP_COMPLETED`.
- Every setup, login success/failure and logout writes a hash-chained audit event.
- **IDs for vaults, items and folders are generated by the client** (UUID), because they are bound into the ciphertext before upload. Reusing one gives `409 ID_TAKEN`.
- **Writes use optimistic concurrency.** A stale `baseRevision` gives `409 REVISION_CONFLICT` with the current version in `error.details`. Deletes are tombstones (no ciphertext) and appear in the change feed.
- **Non-members get `404`** for vaults and items, the same answer as for ids that do not exist. Members lacking a permission get `403 PERMISSION_DENIED`.
- **Owners** of a personal vault have implicit vault, folder, item, custom-field, sharing and encrypted-export permissions; explicit `DENY` grants still override them.
- Item payloads are limited to 256 KiB of ciphertext.

## Attachments, notifications, passkeys, retention

- **Attachments** are encrypted in the browser. Each file gets its own random key; the key is wrapped by the vault key (`attachment-key` context) and the name, type and size are encrypted under the file key. The server stores ciphertext and opaque blobs. Vault key rotation (`POST /vaults/:id/rotate`) must now include `attachments: [{ id, wrappedKey }]` for every live attachment, otherwise `409 REVISION_CONFLICT`. Deleting an item deletes its attachments' ciphertext.
- **Notifications** are written in the same transaction as the event: share received/removed, password changed, recovery used, two-step verification and passkeys added/removed. They contain no secrets or item names. With SMTP configured they are also emailed (see below).
- **Passkeys** are a second factor only. A passkey cannot unlock the vault because it carries no key material; the master password is still needed. Registration and removal need step-up. Challenges live in Redis for 5 minutes and are single use. `WEBAUTHN_RP_ID` defaults to the host of `WEB_ORIGIN`.
- **Audit retention** removes events older than the configured days (minimum 30) and stores the last removed event as a chain anchor, so `GET /audit/verify` still passes and tampering after a purge is still detected. The newest event is never removed. With forwarding on, events that were not delivered yet are never purged.
- **Audit forwarding** sends batches of up to 200 events to `AUDIT_FORWARD_URL` as JSON with `X-PM-Signature: sha256=HMAC(AUDIT_FORWARD_SECRET, body)`. Delivery is in order and at least once; the position only advances after a `2xx`. HTTPS is required in production and redirects are refused.

## Email (optional)

Set `SMTP_URL` (`smtp://user:pass@host:587` with STARTTLS, or `smtps://user:pass@host:465`) and `SMTP_FROM` together. Without them nothing changes: notifications stay in-app and the administrator gets invitation links to hand over.

- **Invitations and admin-created accounts**: `POST /invitations` and `POST /users` email the one-time link to the address. The response is then `{ emailed: true, expiresAt }` and the token is **not** returned. If sending fails, or SMTP is off, the response is `{ emailed: false, inviteToken | activationToken, expiresAt }` as before.
- **Notifications** (share, password change, recovery, two-step verification, passkeys, escrow) are emailed from an outbox: the notification row is the queue and `emailedAt` claims it. Delivery is retried every 15 s, only for notifications from the last 24 h, so enabling SMTP does not replay history. Mail carries a generic sentence and a link to the app, never item names, tokens or keys.
- In production `smtp://` requires STARTTLS. Credentials are never logged.
- Email is not end-to-end encrypted, which is why messages are generic and why the master password can never be reset by email.
