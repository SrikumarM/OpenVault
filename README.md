# Open-Source Self-Hosted Password Manager

A production-quality, open-source, self-hosted, **zero-knowledge-oriented** password manager with its own local user management, organizations, teams, and fine-grained permissions.

> This is a serious security product, not a CRUD app. Security, correctness, and maintainability take priority over speed of delivery.

- Source requirements: [Project_Readmen.md](Project_Readmen.md) (the original master prompt, 130 sections)
- License: [Apache-2.0](LICENSE). Source files carry an `SPDX-License-Identifier: Apache-2.0` header; third-party attributions go in `NOTICE`.
- Status: **MVP feature-complete in code, pre-release**: API, crypto package and web app cover setup, login/unlock, recovery, registration methods, vaults/items, sharing with key rotation, TOTP two-step verification, audit log with integrity check, import/export and a security overview. It also has client-side encrypted attachments, in-app notifications, passkeys as a second factor, an authorization admin UI with a rule simulator, audit retention with signed webhook forwarding, optional organization recovery escrow (opt-in per member, off by default), optional SMTP email, and passkey-only sign-in (WebAuthn PRF, on devices that support it). The crypto design has not been independently reviewed; [docs/CRYPTO-REVIEW.md](docs/CRYPTO-REVIEW.md) is the brief for reviewers. See `startup.bat` to run it locally.

---

## Table of Contents

1. [Goals and Non-Goals](#1-goals-and-non-goals)
2. [Feature Overview](#2-feature-overview)
3. [Technology Stack](#3-technology-stack)
4. [Architecture](#4-architecture)
5. [Security Model](#5-security-model)
6. [Cryptography and Key Hierarchy](#6-cryptography-and-key-hierarchy)
7. [Accounts, Sessions, Devices and Recovery](#7-accounts-sessions-devices-and-recovery)
8. [First-Run Setup and Registration](#8-first-run-setup-and-registration)
9. [Vault Data Model](#9-vault-data-model)
10. [Custom Fields](#10-custom-fields)
11. [Password Generator](#11-password-generator)
12. [Sharing](#12-sharing)
13. [Authorization and Policies](#13-authorization-and-policies)
14. [Dashboard, Security Center and Notifications](#14-dashboard-security-center-and-notifications)
15. [Audit Logging](#15-audit-logging)
16. [Import and Export](#16-import-and-export)
17. [Synchronization and Offline](#17-synchronization-and-offline)
18. [UI/UX and Accessibility](#18-uiux-and-accessibility)
19. [Integration Readiness (Future)](#19-integration-readiness-future)
20. [Email (Optional SMTP)](#20-email-optional-smtp)
21. [Testing Strategy](#21-testing-strategy)
22. [Deployment and Operations](#22-deployment-and-operations)
23. [Project Structure](#23-project-structure)
24. [Documentation Deliverables](#24-documentation-deliverables)
25. [Implementation Roadmap](#25-implementation-roadmap)
26. [Engineering Rules](#26-engineering-rules)
27. [Definition of Done](#27-definition-of-done)
28. [Open Decisions](#28-open-decisions)

---

## 1. Goals and Non-Goals

### Goals

- Client-side encryption; the server never receives plaintext vault secrets in normal operation.
- Local accounts, multi-user organizations, teams, roles, and per-field permissions.
- Secure sharing with key envelopes, expiry, and revocation.
- Passkeys (WebAuthn), TOTP, attachments, version history, trash.
- Full audit trail, security dashboard, import/export, device and session management.
- Self-hosted via Docker Compose, with no external vendor account required.

### Non-Goals (do NOT implement)

- SaaS billing, subscription plans, licensing enforcement
- SCIM, SAML SSO, OIDC login, enterprise identity-provider integrations
- Any external SaaS dependency as a requirement (optional integrations are allowed; core must stay self-contained)

---

## 2. Feature Overview

| Area | Capabilities |
|---|---|
| Vaults | Personal, organization, and shared vaults; folders (nested, cycle-safe); tags; favorites; pinning |
| Item types | Login, Secure Note, Card, Identity, SSH Key, API Credential, Database / Server / Wi-Fi Credential, License Key, Generic Secret (extensible) |
| Login items | Username, password, URLs, notes, TOTP, passkey metadata, attachments, password age and history |
| Custom fields | Vault / folder / item levels, inheritance, 12 field types, per-field permissions |
| Generator | Random password, passphrase, PIN, reusable templates with permissions |
| Sharing | Vault / folder / item / field sharing; invitations; expiry; revocation; emergency access (V2) |
| Authorization | Central permission engine, explicit deny, inheritance, temporary grants, simulator, risk levels, step-up auth |
| Security | Security Center, breach monitoring (privacy-preserving), notifications, sessions, devices |
| Audit | Append-only, tamper-evident logs; search, retention, export |
| Data | Import from major managers; encrypted export; trash with retention |
| UX | Light/dark/system themes, command palette (Ctrl/Cmd+K), WCAG 2.2 AA |

---

## 3. Technology Stack

| Layer | Choice |
|---|---|
| Frontend | Next.js (App Router), React, TypeScript, Tailwind CSS, shadcn/ui, React Hook Form, Zod, TanStack Query; Zustand only where client state is genuinely needed |
| Browser crypto | Web Crypto API, WebAuthn; vetted libraries (e.g. Argon2id via WASM) where the browser has no native API |
| Backend | NestJS, TypeScript, versioned REST (JSON), contract defined by shared Zod schemas |
| Data | PostgreSQL + Prisma; Redis (rate limiting, sessions, challenges, caches) |
| Server auth hashing | Argon2id |
| Testing | Vitest (web, packages), Jest (NestJS), Supertest, Playwright, property-based tests |
| Infra | Docker, Docker Compose, GitHub Actions, structured logging, metrics |
| Tooling | ESLint, Prettier, pnpm workspaces, Turborepo, pinned Node LTS |

---

## 4. Architecture

Start as a **modular monolith**. No microservices. Keep clear module boundaries so parts can be split later.

```text
                    Browser
                       |
                Next.js Frontend
                       |
                   API Client
                       |
                 HTTPS / REST
                       |
                NestJS Backend
        +--------------+--------------+
        |              |              |
  Authentication  Authorization   Audit Service
        +--------------+--------------+
                       |
              Application Services
        +--------------+--------------+
        |                             |
   PostgreSQL                       Redis
```

Backend modules: `auth, users, organizations, teams, roles, permissions, vaults, folders, items, custom-fields, sharing, generator, sessions, devices, security, audit, import, export, attachments, notifications, policies, common`.

---

## 5. Security Model

Security is the highest priority. Before implementation, produce:

- Threat model and trust-boundary diagram
- Attack-surface analysis
- Cryptographic design and key hierarchy
- Authentication, authorization, recovery, and synchronization security models

### Threats to cover

Database compromise, malicious administrator, XSS, CSRF, SQL injection, IDOR, session theft/fixation, credential stuffing, brute force, password spraying, replay, supply-chain attacks, malicious browser extensions, device theft, phishing, malicious import files, permission escalation, insider threats, sharing and recovery abuse, metadata leakage, clipboard leakage, browser storage exposure.

### Baseline controls

| Control | Requirement |
|---|---|
| Headers | CSP (no unsafe inline), HSTS, X-Content-Type-Options, Referrer-Policy, Permissions-Policy, frame protection; Trusted Types where practical |
| CSRF | Explicit protection suited to the auth design; do not rely on SameSite alone; tested |
| XSS | Treated as critical; no `dangerouslySetInnerHTML` unless sanitized; never render imported HTML |
| API | Every request: authenticate, validate, authorize resource and action, apply policy, rate-limit, return safe errors, audit when needed |
| Untrusted input | Never trust client-supplied `userId`, `organizationId`, `vaultId`, `itemId`, role, permission, or field visibility |
| IDOR | Test every resource type (users, orgs, teams, roles, vaults, folders, items, fields, shares, sessions, devices, audit logs) |
| Errors | Typed errors only (`ValidationError`, `AuthenticationError`, `AuthorizationError`, `NotFoundError`, `ConflictError`, `RateLimitError`, `InternalError`); no stack traces, SQL, or crypto internals |
| Rate limits (Redis) | Registration, login, recovery, passkey ops, sharing, import, export, general API |
| Privacy | No unnecessary telemetry; analytics optional and privacy-preserving; never collect secrets |

---

## 6. Cryptography and Key Hierarchy

**Rules:** never invent cryptography; use established primitives and reviewed libraries; use `crypto.getRandomValues()` (never `Math.random()`); never reuse nonces.

```text
Master Password
      |  Argon2id (client-side)
      v
Key Encryption Key (KEK) --- separate derivation ---> Auth credential
      |
      v
Vault Encryption Key (VEK) / per-item Data Encryption Keys (DEK)
      |
      v
Encrypted Data  ->  Server
```

### Design requirements

- Separate keys for: authentication, master password, KDF, vault encryption, sharing, devices, recovery, sessions. One credential must not serve multiple purposes.
- Candidate primitives: AES-GCM (or another reviewed AEAD), Argon2id, HKDF, SHA-256, established public-key / key-agreement libraries.
- Document: key sizes, KDF parameters, salt sizes, nonce handling, auth tags, key wrapping, key rotation.
- **Every encrypted payload carries a version** and algorithm identifiers so data can be migrated. The exact envelope format is defined in `CRYPTOGRAPHY.md` (the JSON shown in the original prompt is conceptual only).
- Never store in plaintext server-side: passwords, API keys, TOTP secrets, notes, CVV, private keys, secret custom fields, recovery secrets, encryption keys.
- Field-level encryption: sensitive fields are independently encrypted so field permissions cannot be bypassed by sending one decrypted object to the browser.

---

## 7. Accounts, Sessions, Devices and Recovery

### Accounts

Registration, login, logout, password change, passkeys, MFA, account deletion, security notifications. Never store, log, or put the master password in a URL.

### Passkeys (WebAuthn)

Register, authenticate, multiple passkeys, naming, removal, challenge expiry, replay protection. Store only required credential data.

### Sessions

- Current/other sessions, expiry, revoke one/all, rotation.
- Secure cookies: `HttpOnly`, `Secure`, `SameSite`; session-fixation protection.
- No long-lived tokens in `localStorage`.

### Devices

Name, type, OS, browser, last active, first seen, session association, trusted/untrusted, revoke device, revoke sessions.

### Recovery

- Recovery must **not** bypass vault encryption: no "forgot password â†’ server decrypts vault".
- Recovery key: generate, verify, rotate; lost-key workflow; audit events.
- Organization recovery is **opt-in escrow** with documented trade-offs.

### Step-up authentication

Required (passkey, password re-entry, or MFA) for: password reveal, vault/plaintext export, recovery, security changes, passkey add/remove, role and permission changes, external sharing, ownership transfer.

---

## 8. First-Run Setup and Registration

### First-run bootstrap

On a fresh install (no users exist):

1. The app shows a one-time **Setup** screen, available only until the first owner exists.
2. The setup flow creates the first owner account and the first organization, and generates that owner's recovery key.
3. The setup flow selects the **registration method** and optionally configures SMTP (see [Email](#20-email-optional-smtp)).
4. After setup completes, the setup endpoint is permanently disabled. This is audited.
5. A setup token printed to the server log on first boot (or supplied via env) protects the screen from being claimed by a stranger.

### Registration methods (instance policy)

The **first user registers** through the setup screen and becomes the owner. After that, the owner/admin chooses which methods are enabled (one or more):

| Method | Behavior |
|---|---|
| **Admin-created** | An admin creates the account (name, email). The user activates it with a one-time link or code and **sets their own master password**, so the admin never knows it and zero-knowledge is preserved |
| **Invite** | An authorized member sends an expiring, single-use invitation; the recipient registers with it |
| **Open** | Anyone who can reach the instance may self-register (optional email verification) |
| **Disabled** | No new accounts |

- The enabled methods are changeable later by users with the right permission; step-up auth is required and the change is audited.
- Registration and activation are rate-limited. Invitations and activation links never contain secrets.
- **Sharing to a not-yet-activated user:** an admin can share items with a newly created user, but the share is stored as a **pending invitation**. The key envelope is created only after the user activates and has a public key. This is the only secure way, since the server cannot wrap keys for someone who has no key yet.
- Without SMTP, the activation link or code is shown to the admin to deliver out of band.

---

## 9. Vault Data Model

```text
Organization
  +-- Members, Teams, Roles, Permissions
  +-- Vaults
        +-- Folders (nested, no cycles)
              +-- Items
                    +-- Fields
```

- Vault types: **Personal** (private), **Organization** (owned by an org), **Shared** (explicit users/teams). Users may belong to multiple organizations, with a clear organization switcher to prevent wrong-org actions.
- Items: versioned (history keeps old values encrypted), tags, favorites, trash (restore, permanent delete, auto-purge with retention e.g. 30 days).
- TOTP: secret, issuer, account, algorithm, digits, period, `otpauth://` parsing, QR import, code generation with countdown. Never log secrets.
- Secure notes: plain text or safely rendered Markdown; never render untrusted HTML.
- Attachments: encrypted client-side, size limits, permission checks, audit, secure download and deletion. Treat files as untrusted.
- Admins do not automatically see private user vaults.
- Deletion semantics (items, trash, account, org, members) are explicitly defined and audited. Ownership transfer needs authorization, step-up auth, confirmation, and an audit event.

---

## 10. Custom Fields

- Definition: name, label, type, description, required, hidden, secret, default, placeholder, validation, sort order, permissions.
- Types: Text, Password, Secret, Notes, URL, Email, Phone, Number, Boolean, Date, DateTime, Select, Multi Select.
- Levels: Vault â†’ Folder â†’ Item, with states **Inherited / Overridden / Locked / Required**, and the UI shows the source (for example "Inherited from Vault").
- Required fields are validated in **both** frontend and backend.
- Hidden â‰  unencrypted: hidden fields show `â€¢â€¢â€¢â€¢â€¢â€¢â€¢â€¢` with Reveal/Copy where permitted, and sensitive ones stay encrypted.
- Permissions are independent: `custom_field.read | create | update | delete | reveal | copy`. A user can have `item.read` without `custom_field.reveal`.
- Enforcement strength: in the MVP, `custom_field.reveal` is enforced by server policy and the UI. It becomes cryptographic for fields with their own key (see [Sharing](#12-sharing)).

---

## 11. Password Generator

- Top-level menu with Random password, Passphrase, PIN, and Custom modes.
- Settings: length, upper/lower/numbers/symbols, avoid ambiguous, character sets, word count, separator, PIN length.
- Cryptographically secure randomness only.
- Reusable **templates** (Production, WiFi, Developer, High Security, Passphrase, PIN) with scope: private, org-wide, team, or vault.
- During item creation, **Generate** offers templates and fills the field immediately; nothing is persisted until the item is saved.
- Permissions: `generator.menu.view`, `generator.use`, `generator.template.create | read | update | delete | use`.

---

## 12. Sharing

```text
User A: decrypt locally -> wrap key for recipient -> server stores ciphertext
User B: decrypt locally with own private key
```

- Per-user public/private key pair; private keys always protected.
- **Key-envelope model:** encrypt the data with a DEK, wrap the DEK per recipient (user, team). Do not encrypt large payloads with long-term public keys.
- Scopes: vault, folder, item, field.
- **Field-level sharing model:** the MVP uses one DEK per item. Field-level permissions (reveal/copy/read) are enforced by server policy and the UI. This is not cryptographic, because a recipient who can decrypt the item can decrypt every field in it. Fields marked **separately shareable** get their own DEK (V2), which makes field-level access cryptographically enforced. The limitation is stated in `SHARING.md`.
- Share permissions: read, edit, reveal field, copy field, share, delete, export.
- Flow: select resource â†’ recipient â†’ permissions â†’ optional expiry â†’ invitation â†’ recipient accepts â†’ cryptographic access.
- Expiry: never / 1 hour / 1 day / 7 days / custom. **The server enforces it.**
- Revocation: revoke, change permissions, extend expiry. Future versions become inaccessible; key rotation may be required. Documented limitation: **already-copied secrets cannot be remotely erased**.
- External sharing: **disabled by default**; if enabled it needs org policy, step-up auth, expiry, recipient verification, limited permissions, and audit. No unauthenticated public password URLs.
- Emergency access (V2): trusted contacts with waiting period, notification, approval, and a revocation window; no plaintext to admins.

---

## 13. Authorization and Policies

### Permission engine

A single centralized engine; no hard-coded roles (roles are dynamic data). Permissions apply at menu, page, section, resource, action, and field levels.

```text
Organization -> Vault -> Folder -> Item -> Field
```

### Evaluation (deterministic, to be formalized in `AUTHORIZATION.md`)

1. Collect grants from user, roles, teams, and resource ACLs, honoring `validFrom` / `expiresAt`.
2. **Explicit deny always overrides allow** at any level.
3. Otherwise the most specific explicit allow wins; with no grant the answer is deny.
4. Then evaluate **policies**; permission AND policy must both pass.
5. Then evaluate cryptographic access (permission says who may; cryptography says who can).

### Registry

Namespaced and extensible, each with a risk level (LOW / MEDIUM / HIGH / CRITICAL). Examples:

| Group | Permissions |
|---|---|
| Dashboard | `dashboard.view.own`, `dashboard.view.org` |
| Vault | `vault.menu.view/create/read/update/delete/share` |
| Folder | `folder.create/read/update/delete/share` |
| Item | `item.create/read/update/delete/reveal/copy/share/export` |
| Custom field | `custom_field.read/create/update/delete/reveal/copy` |
| Generator | `generator.menu.view/use`, `generator.template.*` |
| Sharing | `sharing.menu.view/create/read/update/revoke` |
| Organization | `organization.*`, `member.read/invite/update/suspend/remove`, `team.*`, `role.*`, `permission.*` |
| Security | `security.menu.view/read/manage`, `session.read/revoke/revoke_all`, `device.read/remove` |
| Data | `import.menu.view/execute`, `export.menu.view/execute/encrypted/plaintext` |
| Settings and logs | `settings.menu.view`, `preferences.*`, `audit.read/export`, `logs.menu.view/read/export/manage_retention/manage_storage` |

Examples of risk: `dashboard.view.own` = LOW, `item.update` = MEDIUM, `item.reveal` = HIGH, `export.plaintext` = CRITICAL. High-risk actions may require step-up.

### Policies (separate from permissions)

Require MFA, recent auth for reveal, disable plaintext export, disable external sharing, max share duration, max session lifetime, clipboard timeout, minimum password length.

### Tooling

- **Permission simulator:** "Can Alice do `item.reveal` on Production Vault?" returns the decision plus the reasoning chain, never any secrets.
- **Role editor** with checkbox matrix.
- **Frontend `can("item.reveal")`** hook for UI visibility only. The backend always re-checks.
- Permission changes invalidate caches.

---

## 14. Dashboard, Security Center and Notifications

- **Dashboard:** totals (items, passwords, notes, cards, identities, shared items, folders, orgs), quick actions (only those the user is allowed), recent activity without secret values.
- **Security Center:** score, weak, reused, compromised, and old passwords, expiring credentials/shares, missing MFA/passkeys, suspicious sessions, untrusted devices, recommendations.
- Plaintext-dependent analysis runs **locally in the client**.
- Breach checks use a privacy-preserving mechanism (e.g. k-anonymity range queries). Never send plaintext passwords to third parties.
- **Notifications:** new login/device, passkey added, password changed, item shared/revoked/expiring, permission or role changed, export, recovery attempt, suspicious activity. No secrets in notifications.

---

## 15. Audit Logging

- Append-oriented, tamper-evident (hash-chained), not deletable by ordinary users.
- Records actor, timestamp, resource, action, result, request ID, device; no secret values.
- Event catalog covers auth, vault, item (viewed/revealed/copied), sharing, permissions, import/export, security, settings. The catalog is maintained in `docs/AUDIT-EVENTS.md`.
- Client-side events (reveal/copy) are reported by the client to an authenticated endpoint; this is best-effort and documented as such.
- Search/filter by user, date, action, resource, organization, result, device, IP (where privacy policy allows), severity.
- Log management (Settings â†’ Logs): retention, categories, severity, archive, export, storage configuration. **Access to audit logs is itself audited.**

---

## 16. Import and Export

### Import pipeline

```text
Input -> Format detection -> Parser -> Canonical model -> Validation
      -> Duplicate detection -> Preview -> User confirmation
      -> Client-side encryption -> Vault storage
```

- Adapters: Bitwarden, 1Password, LastPass, KeePass, KeePassXC, Dashlane, NordPass, Chrome, Firefox, CSV, JSON. **Verify each current format specification before implementing.**
- Preview shows counts by type, duplicates, and unsupported fields. Choices per item: skip, merge, replace, duplicate, manual review. Never overwrite silently.
- Treat files as hostile: guard against XSS/HTML injection, prototype pollution, JSON bombs, oversized or deeply nested files, malicious URLs and attachments.

### Export

- Encrypted JSON (encrypted locally; the server never sees plaintext), application backup, standard JSON, CSV where appropriate.
- Options: scope, attachments, metadata, encryption password.
- Plaintext export requires an explicit warning, `export.plaintext`, step-up auth, and can be disabled by org policy.

---

## 17. Synchronization and Offline

- Revisions and version numbers, incremental sync, conflict detection and resolution, tombstones, shared-item sync. **No blind last-write-wins**; the resolution rules are documented in `SYNC.md`.
- Design for future offline support. If implemented: encrypted local storage, minimal decrypted persistence, lock on inactivity, conflict handling. Never casually store plaintext in IndexedDB/localStorage.
- Auto-lock: 1 / 5 / 15 / 30 minutes or never; also lock manually and on security events. Locking clears decrypted state as far as reasonable.
- Clipboard: Clipboard API, feedback, never log, optional auto-clear with a configurable timeout; document browser limits.
- URL matching (design before the extension): exact host, subdomain, scheme, port, path. `example.com` must not match `evil-example.com`.

---

## 18. UI/UX and Accessibility

- Modern, minimal, fast, responsive; light, dark, and system themes; consistent design system.
- Permission-aware navigation:

```text
Dashboard
Vault            All Items, Logins, Notes, Cards, Identities, Folders, Favorites
Generator        Generate, Templates
Sharing          Shared With Me, Shared By Me, Pending, Expiring
Security         Security Center, Audit Logs, Sessions, Devices
Organization     Overview, Members, Teams, Roles & Permissions, Policies
Settings         Preferences, Account, Security, Vault, Import & Export, Privacy, Logs
```

- Tile/card-based settings; preferences for appearance, vault defaults, security UX (auto-lock, clipboard, reveal timeout), generator, notifications.
- Command palette (Ctrl/Cmd+K): search, create login, generate, lock, import, export, settings, security center, all permission-aware.
- Search over decrypted local data (title, username, URL, tags, folder, notes, custom fields); never return inaccessible items. Sorting by name, last used, modified, created; favorites, pinned, recents.
- Friendly security UX copy, such as "Your session expired. Sign in again to unlock your vault."
- **WCAG 2.2 AA:** keyboard navigation, screen readers, focus management, high contrast, reduced motion, accessible dialogs, menus, and forms.
- Performance: virtualized lists; test at 100 / 1k / 10k / 50k items.

---

## 19. Integration Readiness (Future)

Planned for later phases. The goal is a design that doesn't block them today.

### Targets

1. **Browser extension**: autofill, save/update login, generate password, TOTP autofill, passkeys.
2. **Portable Windows executable app**: a standalone desktop client (no installer required) built with **.NET** (self-contained single-file publish) that works against the same server. Local state is protected with Windows DPAPI. It shares test vectors with `packages/crypto` so both implementations stay byte-compatible.
3. **mRemoteNG integration**: remote-connection credentials are fetched from this vault, the way 1Password integrates with it, so connection files never hold plaintext passwords. **Chosen mechanism:** a local CLI (part of the .NET app) registered as an mRemoteNG *External Tool*. It takes a credential reference, resolves it from the unlocked vault, and passes the secret to the session without putting it in a command line or file.

### Design requirements now

| Requirement | Detail |
|---|---|
| Stable client API | Versioned REST with a documented contract (`docs/API.md`) and shared Zod schemas; clients other than the web app are first-class |
| Client-side crypto library | `packages/crypto` is framework-agnostic (usable in browser, Node, and desktop shell) |
| Scoped API tokens / device-bound credentials | Per-integration tokens with minimum permissions (for example read one credential type), revocable, expiring, and visible under Devices |
| Local agent / CLI (V2) | Local-only helper (named pipe / loopback) that unlocks with the user's master key and resolves credential references on demand |
| Credential references | An integration stores a **reference** (vault/item/field ID), never the secret; the secret is resolved at connect time |
| Item types | `Server Credential`, `SSH Key`, and `Generic Secret` carry host, port, protocol, and username fields suitable for remote-session tools |
| Security | Step-up or unlocked-session requirement, no plaintext written to disk, memory cleared after use, every retrieval audited (`item_revealed` with integration ID), per-integration rate limits |
| Threat model | Extension and desktop-agent risks (local malware, IPC hijacking, memory scraping) are covered in `THREAT-MODEL.md` before building |

> The exact mRemoteNG parameters and which of its variables can be used safely must be verified against the current mRemoteNG release when that phase starts. A credential-provider plugin remains a later option.

---

## 20. Email (Optional SMTP)

Email is **optional**. Everything works without it (in-app notifications and copyable invitation links as fallback).

**Implemented:** `SMTP_URL` + `SMTP_FROM` environment variables (see [docs/API.md](docs/API.md#email-optional)); invitation and activation links by email; notification emails from an outbox with retry. **Not implemented:** configuring SMTP from the setup screen, a "send test email" action, and email verification for open registration. Credentials live in the environment, not in the database.

- Configured via environment variables or the first-run setup screen: host, port, TLS mode, username, password, from-address.
- Used for: invitations, security notifications (new device, recovery attempt, share events), optional email verification when registration is `open`.
- Emails never contain secrets, passwords, or recovery keys. Invitation links are single-use, expiring, and rate-limited.
- SMTP credentials are server secrets: stored encrypted at rest, never logged, redacted in the UI, and changes are audited.
- "Send test email" action for admins.
- No dependency on a specific provider; any standard SMTP server works.

---

## 21. Testing Strategy

| Level | Scope |
|---|---|
| Unit | Encryption/decryption, KDF, generator, permission and policy evaluation, custom-field validation, importers, conflict resolution |
| Integration | Registration, login, passkeys, sessions, vault, sharing, permissions, import/export, audit, recovery |
| E2E (Playwright) | Register â†’ create vault/item â†’ generate â†’ save â†’ lock/unlock â†’ share â†’ accept â†’ change permission â†’ revoke â†’ import â†’ export â†’ logout â†’ login |
| Authorization | A cannot access B; viewer cannot edit; editor cannot reveal; revoked/expired shares denied; explicit deny; inheritance; field permissions; org isolation; temporary permissions expire; cache invalidation |
| Security | XSS, CSRF, SQLi, IDOR, SSRF, session fixation/hijack, replay, brute force, rate-limit bypass, escalation, malformed/tampered ciphertext, invalid tags, malicious imports/attachments |
| Other | Accessibility (axe + manual), performance at 100â€“50k items, backup/restore drills |

Dependency security: `npm audit`, dependency scanning, Dependabot, secret scanning, container scanning, lockfiles; never commit secrets.

---

## 22. Deployment and Operations

- **Docker:** `Dockerfile.frontend`, `Dockerfile.backend`, `docker-compose.yml` (frontend, backend, PostgreSQL, Redis); multi-stage builds; non-root containers.
- **Config:** `.env.example`; separate dev/test/staging/prod; validate configuration at startup; no real secrets in git.
- **Reverse proxy and TLS** termination supported; no external vendor account needed.
- **CI/CD:** PR â†’ install, typecheck, lint, unit, integration, build, security scan. Main â†’ build, test, container build, scan, deploy staging, smoke tests. Production deploy needs explicit approval.
- **Monitoring:** API latency, error rate, auth failures, DB/Redis health, CPU/memory, traffic anomalies, rate-limit violations; health and readiness endpoints; no secrets in logs or metrics.
- **Backups and DR:** encrypted DB backups, retention, restore testing; documented RPO/RTO, key handling, and DB/Redis/app recovery.

---

## 23. Project Structure

```text
password-manager/
â”œâ”€â”€ apps/
â”‚   â”œâ”€â”€ web/            # Next.js (app, components, features, hooks, lib, stores, styles)
â”‚   â””â”€â”€ api/            # NestJS (src/<modules>, test)
â”œâ”€â”€ packages/
â”‚   â”œâ”€â”€ crypto/
â”‚   â”œâ”€â”€ authorization/
â”‚   â”œâ”€â”€ validation/
â”‚   â”œâ”€â”€ shared-types/
â”‚   â”œâ”€â”€ api-client/
â”‚   â””â”€â”€ importers/
â”œâ”€â”€ prisma/             # schema.prisma, migrations/
â”œâ”€â”€ tests/              # unit, integration, security, e2e
â”œâ”€â”€ docs/
â”œâ”€â”€ docker/
â”œâ”€â”€ .github/workflows/
â”œâ”€â”€ docker-compose.yml
â”œâ”€â”€ .env.example
â”œâ”€â”€ README.md
â””â”€â”€ LICENSE
```

Adjust if architectural analysis shows a better layout.

---

## 24. Documentation Deliverables

`README.md`, `ARCHITECTURE.md`, `SECURITY.md`, `THREAT-MODEL.md`, `CRYPTOGRAPHY.md`, `AUTHORIZATION.md`, `SHARING.md`, `SYNC.md`, `DATABASE.md`, `API.md`, `IMPORT-EXPORT.md`, `DEPLOYMENT.md`, `BACKUP-RECOVERY.md`, `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, issue and PR templates, security reporting process, with `API.md` documenting endpoint, auth, authorization, request/response, validation, errors, rate limits and security notes (no OpenAPI/Swagger tooling).

---

## 25. Implementation Roadmap

Implement **one phase at a time**; each phase must be tested before the next begins.

| Phase | Name | Key outputs |
|---|---|---|
| 0 | Architecture | Architecture diagram, threat model, trust boundaries, crypto model and key hierarchy, recovery model, authorization model, permission registry, sharing and sync protocols, DB schema, API design, folder structure. **No application code.** |
| 1 | Foundation | Monorepo, Next.js, NestJS, PostgreSQL, Prisma, Redis, lint/format, Docker, test harness, CI |
| 2 | Authentication | First-run setup, registration modes, login/logout, sessions, password change, passkeys, devices, rate limiting |
| 3 | Cryptographic foundation | KDF, key hierarchy, encrypt/decrypt, key wrapping, versioning, comprehensive crypto tests (**gate: do not proceed until complete**) |
| 4 | Vault | Vaults, folders, items, custom fields, tags, favorites, search, trash, version history |
| 5 | Password generator | Generator, templates, template permissions, item-creation integration |
| 6 | Sharing | Key pairs, key envelopes, invitations, vault/folder/item/field sharing, expiry, revocation |
| 7 | Authorization | Orgs, teams, roles, registry, ACL, inheritance, explicit deny, temporary permissions, simulator, policy engine |
| 8 | Dashboard and security | Dashboard, Security Center, scoring, notifications, activity |
| 9 | Audit | Central audit service, search, retention, log management, tamper evidence |
| 10 | Import/Export | Canonical model, adapters, preview, duplicates, conflicts, encrypted export, export permissions |
| 11 | Attachments and TOTP | Encrypted attachments, TOTP, QR import, secure file handling |
| 12 | Hardening | OWASP, threat-model, authz and crypto reviews; dependency audit; pen-style tests (XSS, CSRF, IDOR, escalation) |
| 13 | Deployment | Production Docker, reverse proxy, TLS, monitoring, backups, restore, DR, SMTP configuration docs |
| **V2** | Integrations | Scoped API tokens, local agent/CLI, browser extension, portable Windows app, mRemoteNG integration, emergency access |

### First task

Before writing application code, produce: system architecture, threat model, key hierarchy, recovery design, authorization architecture, permission registry, sharing/key-envelope protocol, sync protocol, Prisma schema, API contract (`docs/API.md` + shared Zod schemas), frontend routes and component architecture, backend module architecture, canonical import/export model, audit event catalog, security policy model, testing strategy, Docker/deployment architecture, backup/DR architecture, and the implementation roadmap. **Validate the architecture first, then implement.**

---

## 26. Engineering Rules

1. **Never invent cryptography.** If uncertain, stop and explain alternatives.
2. **Never trust the frontend.** The backend enforces authentication, authorization, permissions, policies, ownership, and field access.
3. **Separate permission from encryption.** Permission = who is allowed; cryptography = who can decrypt. Both must be correct.
4. **Never log secrets:** passwords, API keys, TOTP secrets, keys, master password, notes, CVV, recovery secrets, secret custom fields.
5. **Audit security-sensitive actions:** reveal, copy, export, sharing, permission/role changes, recovery, passkey and security-setting changes.
6. **Do not build everything at once.**
7. Analyze requirements, identify contradictions and risks, propose architecture and trade-offs, then design data, API, and tests, **then** implement.
8. If a requirement conflicts with security: **stop and explain**. Label MVP-only shortcuts `MVP LIMITATION` and describe the production solution.

---

## 27. Definition of Done

CRUD working is not "done". The project is complete only when all of the following hold.

- [ ] **Security:** threat model and crypto architecture documented; no plaintext vault secrets server-side; recovery documented; secure auth, passkeys, sessions, devices, rate limiting, XSS/CSRF protections, IDOR tests, centralized authorization, security headers
- [ ] **Vault:** all item types, TOTP, attachments, custom fields, folders, tags, favorites, version history, trash _(done so far: attachments, version history, recycle bin, folders, tags, favorites, expiry, custom fields via templates, passphrase generator, several vaults per person (create, colour, delete, move items between vaults), template libraries outside vaults (personal and organization), generator page, three-pane workspace with details and history, in-app dialogs)_
- [ ] **Sharing:** vault/folder/item/field sharing, key envelopes, invitations, expiry, revocation, audit
- [ ] **Permissions:** menu/page/resource/action/field levels, explicit deny, inheritance, temporary permissions, roles, teams, user grants, simulator, risk levels, step-up auth _(done so far: database-driven menu, built-in and custom roles, grants, simulator, risk levels, step-up, folder and item sharing with their own keys and expiry, own and any permissions for account security with self-service restrictable on the Member role (ADR-007), cloud-console style user creation with a temporary password and "must change at next sign-in" (ADR-008), roles chosen while adding people and per-person rules with Check access in the user's panel (ADR-009), the password asked only when needed, restore-to, organization figures, organization icons, audit filters, sharing by rules with Sync and template files governed by role (ADR-010), organization settings in a searchable list with branding, formats, clipboard clearing, password length, sign-in limits, allowed origins and addresses, and data retention, all governed by roles and rules (ADR-011); teams are not built yet)_
- [ ] **Generator:** dedicated menu, secure generation, templates and template permissions, item-creation integration
- [ ] **Dashboard and Security Center:** statistics, activity, quick actions, security score
- [ ] **Audit:** complete, secret-free, append-only, searchable, retention, export, log management, audit access audited
- [ ] **Import/Export:** multiple formats, canonical model, preview, duplicates, conflicts, encrypted export, plaintext policy, safe file handling
- [ ] **Settings:** preferences, account, security, vault, organization, privacy, import/export, log management
- [ ] **Setup and email:** first-run setup, registration modes, optional SMTP
- [ ] **Quality:** unit, integration, E2E, security, accessibility, and performance tests; Docker deployment; CI/CD; backup/restore; full documentation

---

## 28. Open Decisions

Decided: license Apache-2.0; field sharing is per-item DEK with policy-level field permissions in the MVP (per-field keys in V2); mRemoteNG via CLI as an External Tool; portable Windows app in .NET; registration methods are selectable (Â§8).

Still open:

| # | Decision | Notes |
|---|---|---|
| 1 | Audit of client-side reveal/copy | Best-effort, client-reported (the server cannot observe it) |
| 2 | Numeric targets | RPO/RTO, p95 latency, supported browsers, scale per instance |
| 3 | Internationalization | Decide whether to design i18n in from the start |

---

## Contributing and Security

See `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, and `SECURITY.md` (to be created in Phase 0/1). Report vulnerabilities privately through the process described in `SECURITY.md`; do not open public issues for security bugs.
