# Architecture

Status: **Draft for review (Phase 0).** A modular monolith: one web app, one API, PostgreSQL, Redis.

## 1. System context

```text
 Browser (Next.js app)                 Future: .NET portable app, CLI, extension
   |  Web Crypto / Argon2id WASM         |
   |  decrypts and encrypts locally      |
   +------------- HTTPS / REST ----------+
                     |
              +------v-------+
              |  NestJS API  |   TRUST BOUNDARY: server sees only ciphertext + metadata
              +------+-------+
        auth | authz | policy | audit | modules
              |
      +-------+--------+
      |                |
 PostgreSQL          Redis
 (ciphertext,     (rate limits, challenges,
  metadata)        short-lived session data)
 SMTP (optional)
```

## 2. Trust boundaries

| Boundary | Trusted side | Untrusted side |
|---|---|---|
| Browser ↔ network | Browser memory after unlock | Network, proxies |
| Client ↔ API | Client-side keys | API server, DB, admins (see zero-knowledge model) |
| API ↔ DB/Redis | API process | Stored data at rest (assume it can be copied) |
| API ↔ files | None | Uploaded attachments, imported files |
| Client ↔ extensions/integrations | None | Browser extensions, other local processes |

## 3. Backend module boundaries

Each module owns its tables and exposes a service interface; no module reads another module's tables directly.

| Module (`apps/api/src/`) | Responsibility |
|---|---|
| `auth` | Login, sessions, passkeys, two-step codes, step-up, recovery, first sign-in, trusted browsers |
| `registration` | Sign-up methods (invitation, open sign-up) |
| `setup` | First-run setup, and restoring a backup onto a fresh server |
| `admin` | People, the overview, account settings, icons |
| `rbac`, `access`, `authz` | Roles, permissions and resource grants; the checks every controller calls |
| `vault` | Vaults, items, history, attachments, templates, sharing, scopes, transfer, recycle bin |
| `settings` | Organization settings (security, data retention, look) |
| `backups` | Scheduled and offline database backups, destinations, retention, restore (ADR-019) |
| `notifications`, `mail` | Notification center and the email outbox |
| `audit` | Append-only, hash-chained events and their forwarding |
| `health` | Liveness and readiness |
| `common` | Config validation, errors, Prisma, Redis, request IDs |

Shared code lives in `packages/`: `crypto` (client-side encryption), `authorization` (permission names and checks), `validation` (Zod schemas shared by the API and the web app).

## 4. Request pipeline (every API call)

```text
request id -> rate limit -> authenticate (session cookie) -> CSRF check
 -> validate input (Zod/DTO) -> authorize (permission engine + policy)
 -> execute in a transaction -> audit event -> safe response / typed error
```

`organizationId`, `vaultId`, `userId`, and similar fields supplied by the client are never trusted; scope is derived from the session and re-verified against stored membership.

## 5. Session and CSRF design

- Cookie sessions: `HttpOnly; Secure; SameSite=Lax` (Strict for the auth cookie where UX allows), rotated on login, privilege change, and step-up.
- State-changing requests need a CSRF token (double-submit with a signed value) plus an `Origin` check. SameSite alone is not relied on.
- Non-browser clients (CLI, desktop, extension) use scoped, revocable, device-bound tokens (V2) instead of cookies.

## 6. Data storage

- PostgreSQL holds ciphertext blobs plus the minimum clear metadata: IDs, types, revision numbers, timestamps, sizes, relationships. Everything else is encrypted (see `CRYPTOGRAPHY.md` §6).
- Redis holds only ephemeral data (rate-limit counters, WebAuthn challenges, step-up state). Losing Redis must never lose user data.
- Attachments: encrypted client-side; stored as blobs on a local volume or S3-compatible storage (configurable). The server never decrypts them.

## 7. Synchronization

Per-item `revision` numbers and a per-vault change cursor. Clients upload with the base revision; a mismatch returns a conflict and the client merges or lets the user pick. Deletes are tombstones. Details in `SYNC.md`.

## 8. Deployment topology (self-hosted)

`docker-compose`: `web`, `api`, `postgres`, `redis`, optional `reverse-proxy` (TLS). All containers run as non-root with read-only filesystems where possible. Config validated at startup.

## 9. Key decisions

| Decision | Choice | Reason |
|---|---|---|
| Monolith vs services | Modular monolith | Simpler to secure and operate; modules can split later |
| Where crypto runs | Client | Zero-knowledge goal |
| Sessions | Cookies + CSRF | No long-lived tokens in browser storage |
| Search | Client-side over decrypted data | Server cannot search ciphertext; it only filters by permission |
| Authorization | One central engine in `packages/authorization` used by API (authoritative) and web (UI hints) | Avoid divergent rules |
| Item metadata | Encrypted by default | Reduce leakage if the DB is compromised |
| Organization settings ([ADR-011](adr/011-organization-settings-and-branding.md)) | One registry of settings (section, permission, schema, default) stored as JSON; public settings for the first paint; allowed addresses and origins; a list layout for Settings and Users; icon-only menu; one Shared by me list; audit pages | Settings change in seconds and are audited; each section is governed like any permission |
| Everyday administration ([ADR-010](adr/010-everyday-administration.md)) | Password asked only when the server wants it; restore-to; organization figures; organization icons; audit filters; sharing by rules with Sync; template files governed by role | Fewer prompts, nothing restored by surprise, admins see the organization without seeing vaults |
| Roles when adding people ([ADR-009](adr/009-permissions-when-adding-people.md)) | Add user in three steps with roles under the Change roles rules, invitations re-checked at acceptance; per-person rules and Check access in the user's panel; ended sessions say why | Cloud-console user creation, one place for one person's permissions, no silent sign-outs |
| Temporary passwords ([ADR-008](adr/008-temporary-passwords.md)) | A sign-in credential only; the account's keys are created in the person's browser at first sign-in, from a password of their own by default | Cloud-console user creation without the administrator being able to open the vault |
| Own and any ([ADR-007](adr/007-own-and-any.md)) | Self-service `account.*` permissions on routes without a user id; administrative `member.*` counterparts that never target yourself and never add | One engine for both sides; restrictable per role, per person (DENY) and by custom role |
