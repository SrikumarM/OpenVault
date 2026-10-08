# Authorization Architecture

Status: **Draft for review (Phase 0).**

## 1. Principles

- One central permission engine (`packages/authorization`). The API is authoritative; the web app uses the same code only for UI hints (`can("item.reveal")`).
- Roles are data, never hard-coded.
- **Permission answers who is allowed. Cryptography answers who can decrypt. Both must pass.**
- Permissions AND policies must both allow.

## 2. Model

```text
Subject (user, via roles and teams) --has--> Grant(permission, effect, scope, validFrom, expiresAt)
Scope: Organization > Vault > Folder > Item > Field
```

A `Grant` has `effect = ALLOW | DENY`, a permission key, a scope resource, and optional time window.

## 3. Evaluation algorithm

Input: `(user, permission, resource)`.

1. Resolve the resource's scope chain: `field → item → folder (ancestors) → vault → organization`.
2. Collect active grants (time window valid) for the user, the user's roles, and the user's teams, on every scope in the chain.
3. If **any** active `DENY` exists on any scope in the chain → **DENIED** (explicit deny always wins).
4. Otherwise, find `ALLOW` grants. The user is allowed if at least one exists on any scope in the chain (a grant at a higher scope is inherited downward). No grant → **DENIED**.
5. Evaluate policies (MFA required, recent auth for reveal, plaintext export disabled, and so on). Any failure → **DENIED** with a policy reason, or **STEP_UP_REQUIRED** where re-authentication can satisfy it.
6. Return the decision and a reasoning trace. The trace is used by the simulator and never contains secrets.

Rules that remove ambiguity:

- Precedence is fixed: **explicit deny > explicit allow > default deny**. There is no priority number, so no tie-breaking.
- Deny cannot be overridden at a lower scope, so a folder-level deny blocks an item-level allow.
- Expired or not-yet-valid grants are ignored by the server on every check.
- Permission changes invalidate cached decisions (cache keyed by a per-user permission version).

## 4. Permission registry

Registered in code and seeded to the database. Format: `<resource>.<action>`. New permissions are added without changing the engine. Risk levels: **L**ow, **M**edium, **H**igh, **C**ritical. Risk H and C actions support step-up.

| Permission | Risk | Permission | Risk |
|---|---|---|---|
| `dashboard.view` | L | `item.create` | M |
| `vault.menu.view` | L | `item.read` | M |
| `vault.create` | M | `item.update` | M |
| `vault.read` | L | `item.delete` | H |
| `vault.update` | M | `item.reveal` | H |
| `vault.delete` | H | `item.copy` | H |
| `vault.share` | H | `item.share` | H |
| `folder.create/read/update` | L/L/M | `item.export` | H |
| `folder.delete` | M | `custom_field.read` | M |
| `folder.share` | H | `custom_field.create/update/delete` | M |
| `custom_field.reveal` | H | `custom_field.copy` | H |
| `generator.menu.view`, `generator.use` | L | `generator.template.create/read/update/delete/use` | L |
| `sharing.menu.view`, `sharing.read` | L | `sharing.create/update` | H |
| `sharing.revoke` | M | `organization.menu.view/read` | L |
| `organization.update` | H | `member.read` | L |
| `member.invite/update` | H | `member.suspend/remove` | H |
| `team.read` | L | `team.create/update/delete/manage_members` | M |
| `role.read` | L | `role.create/update/delete/assign` | C |
| `permission.read` | L | `permission.assign/revoke` | C |
| `security.menu.view/read` | L | `security.manage` | H |
| `session.read` | L | `session.revoke/revoke_all` | M |
| `device.read` | L | `device.remove` | M |
| `import.menu.view` | L | `import.execute` | M |
| `export.menu.view` | L | `export.execute` | H |
| `export.encrypted` | H | `export.plaintext` | C |
| `settings.menu.view` | L | `preferences.read/update` | L |
| `audit.read` | M | `audit.export` | H |
| `logs.menu.view/read` | M | `logs.export` | H |
| `logs.manage_retention/manage_storage` | C | `settings.registration.manage` | C |
| `escrow.manage` | C | `escrow.recover_member` | C |

Naming decision: reveal and copy of a password use `item.reveal` / `item.copy` (field-specific: `custom_field.reveal` / `custom_field.copy`). There are no separate `password.*` permissions.

## 5. Policies

Stored per organization (and instance-wide for registration methods): require MFA, recent authentication for reveal, disable plaintext export, disable external sharing, maximum share duration, maximum session lifetime, clipboard timeout, minimum master-password length. Policies can only restrict; they never grant.

## 6. Step-up authentication

Required for: password reveal (when policy says), vault or plaintext export, recovery, security changes, passkey add/remove, role and permission changes, external sharing, ownership transfer, changing registration methods. Satisfied by passkey, password re-entry, or MFA within a configurable window; each use is audited.

## 7. Enforcement strength

| Control | Enforced by |
|---|---|
| Access to ciphertext, membership, expiry, revocation | Server (authoritative) |
| Ability to decrypt | Cryptography (key envelopes) |
| Field-level reveal/copy in the MVP | Server policy + UI (not cryptographic; see README §12) |

## 8. Permission simulator

An admin chooses a user, a resource, and an action. The engine returns `ALLOWED | DENIED | STEP_UP_REQUIRED` with the trace (which grants matched, which denies applied, which policy blocked). It reads no secret values.

## 9. Required tests

User A cannot access User B; viewer cannot edit; editor cannot reveal; revoked and expired grants deny; explicit deny beats allow at any scope; inheritance works down the chain; field permissions work; organization isolation; team permissions; temporary grants expire; permission changes invalidate caches. These are the Phase 7 gate and run on every PR.
