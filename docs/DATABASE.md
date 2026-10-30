# Database

Status: **Draft (Phase 0/1).** Source of truth: [apps/api/prisma/schema.prisma](../apps/api/prisma/schema.prisma).

## Principles

- Ciphertext columns are `Bytes` and opaque to the server. The server never holds a key that can decrypt them.
- Clear metadata is limited to IDs, `type`, revision, timestamps, relationships and sizes (needed for sync and authorization).
- Item, folder, vault and organization names are encrypted (`*Ct` columns), so the server cannot search or sort by name. Search is client-side.
- Deletes of synced data are tombstones (`deletedAt`). Purging is a separate retention job.
- `AuditEvent` is append-only and hash-chained (`prevHash`, `hash`). The application database role gets no UPDATE or DELETE on it.
- `Session.tokenHash` stores a hash of the cookie, not the cookie.

## Tables

| Group | Tables |
|---|---|
| Instance | `InstanceSettings` (singleton: setup state, enabled registration methods) |
| Identity | `User`, `Session`, `Device`, `Invitation` |
| Org / RBAC | `Organization`, `Membership`, `Team`, `Role`, `Grant` |
| Data | `Vault`, `KeyEnvelope`, `Folder`, `Item` |
| Audit | `AuditEvent` (indexes on `at`, `actorId`+`at`, `action`+`at` for the viewer's filters) |
| Organization icons | `OrgIcon` (PNG, ≤ 32 KB, unique name per organization) |
| Sharing rules | `ShareRule` (encrypted definition, plain recipients), `ShareRuleItem` (items a rule shared) |
| Backups (ADR-019) | `BackupDestination` (credentials sealed in `secretsCt`), `BackupKey` (age public keys only), `BackupJob`, `BackupRetention`, `BackupRun` (one per attempt: file, size, SHA-256, key fingerprints, schema version, `deletedAt`/`deletedBy` when retention removed the file); `InstanceSettings.keyCheck` (HMAC of a constant under `AUDIT_HMAC_KEY`, so a restore can tell a backup made under another key) |
| Organization settings | `InstanceSettings.settings` (JSON, by key from the registry in `@pm/validation`; missing = default) and `InstanceSettings.logo` (an uploaded logo, PNG) |

## Notes and open items

- `Grant` is flattened per user for the MVP. Role and team grants expand to user grants in the permission service. Revisit for scale.
- Custom fields live inside the encrypted item payload in the MVP (README §10), so there is no separate table.
- Attachments, notifications, import/export jobs, passkeys and TOTP tables arrive with their phases.
- Pending shares to unactivated users are `Invitation(kind=SHARE)`. The `KeyEnvelope` is created after activation.
- Not yet reviewed: indexes for sync cursors and audit queries. Tenant isolation is enforced in the service layer and covered by tests.
- The schema has not been validated with `prisma validate` yet.
