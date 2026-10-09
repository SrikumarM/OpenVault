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
| `item.history_read`, `item.restore` | M | `item.purge` | H |
| `template.read` | L | `template.manage` | M |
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

## 10. Roles and the menu

**Roles.** A role is a named set of organization-level permissions (`Role`, `RolePermission`, `MemberRole`). Every active member has the built-in **Member** role (use the app, manage your own account); administrators give others more, either a built-in role (**Auditor**: read the audit log and see who has which role; **Admin**: everything assignable except critical permissions) or a custom role. Built-in roles are re-synced from `apps/api/src/rbac/system-roles.ts` at startup, so editing them in the database has no lasting effect. Organization owners (the `Membership.isOwner` flag) hold every organization permission and are not part of the role model.

**How a role enters the algorithm.** A role does not add a second kind of decision. For a person, each role they hold becomes an `ALLOW` grant at the organization scope for each permission in it (in the trace as `role:<id>`), exactly like an individual grant. Section 3 is unchanged: an explicit `DENY` beats a role, and no grant means denied.

**What a role can never hold.** Permissions that open vault contents come from sharing a vault, which needs a key envelope the administrator does not have. Roles are handed out by administrators, so they may not carry `vault.`, `folder.`, `item.`, `template.`, `custom_field.`, `sharing.` or `export.` permissions (the `*.menu.view` ones, which only show a menu, are fine). `POST /roles` and `PATCH /roles/:id` reject them with `NOT_ASSIGNABLE`.

**No escalation.** Putting a permission into a role, or giving someone a role that holds it, needs you to hold that permission yourself (`ESCALATION`); you cannot give yourself more roles (`SELF_ESCALATION`). All role changes need step-up (`role.create`, `role.update`, `role.delete`, `role.assign` are critical) and are audited.

**The menu is data.** Menus, sub-menus, tabs and actions are rows of `Resource` (adjacency list: `parentId`, `type` MENU / SUBMENU / TAB / ACTION, `route`, `icon`, `sortOrder`, the `permission` that decides it, `access` VIEW / MANAGE, `scope` ORG / VAULT). The set is versioned with the code (`resource-tree.ts`) and written to the database at startup; nodes that disappear from the code are switched off. `GET /me/manifest` evaluates the person's permissions (organization level for `ORG` nodes, the vault they are working in for `VAULT` nodes), keeps what they may use, and drops headings left empty. The web app builds its sidebar and its buttons from that answer and refreshes it when the vault changes, when the tab is focused and every minute. A page that is not in the menu sends the person to the first page that is.

**What the tree holds today.** Overview (`/dashboard`), Vault (`/vault`, with its tabs and actions), All vaults (`/vaults`, decided like the vault menu), Import/Export (`/transfer`), Tools with Generator (`/generator`, every member), Administration with Audit, Access and Roles, and Settings. Inside the vault, the Templates, Recycle bin and Vault settings nodes decide the header buttons and the recycle bin entry of the folder pane.

**The menu is a convenience, not the lock.** Every route still checks the permission itself (`AccessService.require` / `requireOrg`, or `@RequireResource(key)` which looks the key up and runs the same check), so hiding a button never protects anything and showing one never grants anything.

**What the server cannot enforce.** Items are encrypted in the browser, so the server cannot stop a client from displaying data it already has. The actions `vault.items.action.view_decrypted` and `...copy` therefore map to `item.read`: without it the server does not send the ciphertext or the key at all; with it, whether the app offers a "Show" button is up to the menu. Plaintext export is the exception that is enforced server-side (`export.plaintext`, step-up).

## 11. Folder and item shares

A shared folder or item gives each recipient grants at that folder or item (`scopeType` `folder` or `item`): **Read only** is `folder.read` and `item.read`; **Read and edit** adds `item.create`, `item.update`, `item.history_read` and, for folders, `folder.create`. Recipients never get delete, purge or sharing permissions. The sharer must hold every permission they give at that place (no escalation). An optional expiry is enforced by the server.

Membership: a vault's owner and the people holding a vault key envelope are members of the whole vault. Someone holding a scope envelope is a member only of that folder or item and what is inside it; anything else in the vault answers 404 as for a stranger. The vault-wide feed (`/changes`) stays members-only; recipients read their shares through `/shared-with-me`.
