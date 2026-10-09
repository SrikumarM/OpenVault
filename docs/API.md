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
| Folders | `POST /vaults/:id/folders`, `PUT /folders/:id`, `DELETE /folders/:id` (`{ baseRevision, withContents? }`: a folder that is not empty needs `withContents: true`, otherwise `409 FOLDER_NOT_EMPTY`) | 4 (done) |
| Templates | `POST /vaults/:id/templates` `{ id, definitionCt }`, `PUT /templates/:id` `{ baseRevision, definitionCt }`, `DELETE /templates/:id` (all `template.manage`; `409 TEMPLATE_IN_USE` while any item, including one in the recycle bin, refers to it), `PUT /vaults/:id/template` and `PUT /folders/:id/template` `{ templateId \| null }` (`409 TEMPLATE_LOCKED` unless the vault or the folder's subtree has no items). Templates are returned in `GET /vaults/:id/changes` as `templates`, and vaults carry `templateId`. | 12 (done) |
| Vaults | `POST /vaults` (everyone owns exactly one vault: `409 VAULT_LIMIT` for a second), `GET /vaults` (own vault first, then vaults shared with you; adds `owner`, `ownerEmail`, `members`, `templateId`), `PUT /vaults/:id/meta` `{ keyVersion, metaCt }` (rename; `vault.update`; `409 KEY_VERSION_STALE` unless sealed under the current key). A vault cannot be deleted on its own. | 12 (done) |
| Sessions | `GET /auth/sessions` (your own: `id`, `userAgent`, `ip`, `createdAt`, `lastSeenAt`, `current`), `DELETE /auth/sessions/:id` (ending the current one also clears the cookie), `POST /auth/sessions/revoke-others` (step-up) | 12 (done) |
| Auto-lock policy | `GET /policy` (any signed-in user: `{ maxIdleLockMinutes }`), `PUT /settings/security` `{ maxIdleLockMinutes: 1..1440 \| null }` (`security.manage`, step-up) | 12 (done) |
| History and recycle bin | `GET /items/:id/versions` (`item.history_read`), `DELETE /items/:id/versions` (`item.delete`), `GET /vaults/:id/trash` (`item.restore`), `POST /items/:id/restore` `{ folderId? }` and `POST /folders/:id/restore` (`item.restore`), `DELETE /items/:id/purge`, `DELETE /folders/:id/purge` and `DELETE /vaults/:id/trash` (`item.purge`), `GET /vaults/:id/rotation-extras` (`sharing.revoke`, used when the vault key is replaced) | 12 (done) |
| Account secrets | `POST /auth/account-password/change` `{ currentAuthKey, kdfSalt, kdfParams, authKey }` (new sign-in proof only; signs every device out; a one-secret account keeps its old secret as the vault passphrase), `POST /auth/passphrase/change` `{ vaultKdfSalt, vaultKdfParams, wrappedAccountKey }` (needs a fresh step-up; sessions stay). Login, `GET /auth/keys`, register, setup and recovery carry the optional `vaultKdfSalt`/`vaultKdfParams`. | 13 (done) |
| Folder and item sharing | `GET /vaults/:id/scopes` (shared folders and items with their wrapped keys; people for those with `sharing.read`), `GET /vaults/:id/governed?scopeType&scopeId` (what a scope key protects, with the parent key id), `POST /vaults/:id/scopes` (share: new key, everything inside re-wrapped, envelopes and levels for the recipients; `409 SCOPE_CHANGED`, `WRONG_KEY`, `ALREADY_SHARED`), `POST /scopes/:id/members`, `PATCH /scopes/:id/members/:userId` `{ level?, expiresAt? }`, `DELETE /scopes/:id/members/:userId` (returns `rotationRequired`), `POST /scopes/:id/rotate`, `DELETE /scopes/:id` (stop sharing; re-wrapped to the parent), `PUT /scopes/:id/templates`, `GET /shared-with-me`, `GET /shared-by-me`, `DELETE /items/:id/versions/:versionId`. Writes inside a shared part must use its key (`409 WRONG_KEY`); moves across its edge are refused (`409 SCOPE_BOUNDARY`). | 13 (done) |
| Sharing | `GET /users/lookup?email` (colleagues only, rate limited), `GET/POST /vaults/:id/members` (envelope + permissions + optional expiry; fingerprint must match), `DELETE /vaults/:id/members/:userId` (returns `rotationRequired`), `POST /vaults/:id/rotate` (new key version, re-wrapped item keys and folder names, envelopes for exactly the remaining members), `GET/POST /vaults/:id/pending-shares` (recipient not activated yet) | 6 (done) |
| Roles | `GET /roles` (`role.read`: roles with permissions and head count, plus `catalog` of everything a role may hold, its risk and whether you hold it), `POST /roles` `{ name, description?, permissions[] }`, `PATCH /roles/:id`, `DELETE /roles/:id`, `PUT /members/:userId/roles` `{ roleIds[] }` (all need step-up; `403 SYSTEM_ROLE` for built-in roles, `400 NOT_ASSIGNABLE` for vault-content permissions, `403 ESCALATION` for permissions you do not hold, `403 SELF_ESCALATION`, `400 OWNER_HAS_ALL`, `400 BASELINE_ROLE`) | 12 (done) |
| Menu | `GET /me/manifest?vaultId` (the person's pruned menu tree plus a flat `allowed` list and `permVersion`), `GET /auth/me` (adds `organization: { id, owner, roles[] }` and `permVersion`), `GET /authz/members` (adds each person's `roles`) | 12 (done) |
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

- **Attachments** are encrypted in the browser. Each file gets its own random key; the key is wrapped by the vault key (`attachment-key` context) and the name, type and size are encrypted under the file key. The server stores ciphertext and opaque blobs. Vault key rotation (`POST /vaults/:id/rotate`) must now include `attachments: [{ id, wrappedKey }]` for every live attachment, `templates: [{ id, baseRevision, definitionCt }]` for every live template, `versions: [{ id, wrappedDek }]` for every history and bin row, and the folders in the bin next to the live ones (`GET /vaults/:id/rotation-extras` lists them), otherwise `409 REVISION_CONFLICT`. Moving an item to the recycle bin leaves its attachments in place (they cannot be downloaded); they are erased when the item is purged.
- **Templates** are user-defined lists of typed fields. The whole definition, name included, is ciphertext under the vault key (`template` context, bound to template id and revision, like folder names), so the server never learns the fields. What it can see and enforces: a template is referenced by `templateId` on vaults, folders and items. Effective template of an item = nearest folder up the tree with one, else the vault's, else none; `POST /vaults/:id/items` must carry exactly that `templateId` (`409 TEMPLATE_MISMATCH` otherwise) and it never changes afterwards. A move of an item, or of a folder that holds items, is refused if it would change the template that applies. A template can be edited or deleted only while no item refers to it, and the template of a vault or folder can be changed only while that vault or folder subtree holds no items. Items in the recycle bin count until they are purged; purging clears their `templateId`. Deleting an unused template clears the assignments that pointed at it.
- **History** keeps the ciphertext an update replaces (`ITEM_HISTORY_MAX`, default 10, newest kept). Each row is the item as it was at one revision: its wrapped key, payload and key version. The server cannot read them; the browser decrypts a version with the vault key exactly like the live item. Restoring a version is an ordinary update written by the client, so the current version becomes history in turn.
- **Recycle bin.** `DELETE /items/:id` and `DELETE /folders/:id` move things to the bin: the ciphertext moves to a `DELETE` version row, the item row becomes a tombstone (so sync clients drop it) and the **revision does not change**, which keeps the stored ciphertext valid when it is restored. Restore copies the ciphertext back (to the original folder if it is still live, otherwise the vault root). Deleting a folder with contents moves the folder, its sub-folders and every item to the bin as one batch; restoring the folder restores the batch. Purging erases ciphertext, history and attachments for good and leaves only the tombstone. Items older than `TRASH_RETENTION_DAYS` (default 30, 0 = keep) are purged hourly (`trash.auto_purge`).
- **Idle sessions.** A session not used for `SESSION_IDLE_TIMEOUT_MINUTES` (default 60, 0 = off) is revoked the next time it is presented; `lastSeenAt` is refreshed at most once a minute while it is in use. This is separate from the browser's auto-lock, which removes the keys from memory (default 5 minutes, chosen per device, capped by `maxIdleLockMinutes`). When the server answers `UNAUTHENTICATED` the web app returns to the sign-in screen.
- **Roles and the menu.** A role is a named set of organization permissions. Built-in roles are Member (everyone, always applied), Auditor and Admin; they are kept in step with the code at startup and cannot be edited. Owners (the `isOwner` flag on the membership) hold every organization permission and are not assignable roles. A role is applied as an ordinary `ALLOW` at the organization scope, so an explicit `DENY` still wins. Roles cannot contain permissions that open vault contents (`vault.`, `folder.`, `item.`, `template.`, `custom_field.`, `sharing.`, `export.` other than the `*.menu.view` ones); those come from sharing, which needs a key envelope. The menu tree is the `Resource` table (menus, sub-menus, tabs, actions as an adjacency list), synced from `apps/api/src/rbac/resource-tree.ts` at startup. Each node names a permission and a scope (`ORG`, or `VAULT` for the vault being worked in). `GET /me/manifest` returns only the nodes the caller may use; a heading with nothing under it is dropped. `@RequireResource("admin.roles.action.create")` protects a route by a node key, with the same permission check the menu used.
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
