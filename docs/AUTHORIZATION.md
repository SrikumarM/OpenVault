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
| `dashboard.view.own` (Overview: your figures), `dashboard.view.org` (the organization's figures) | L / M | `item.create` | M |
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
| `sharing.revoke` | M | `organization.read` | L |
| `organization.update` | H | `member.read` | L |
| `member.invite/update` | H | `member.suspend/remove` | H |
| `team.read` | L | `team.create/update/delete/manage_members` | M |
| `role.read` | L | `role.create/update/delete/assign` | C |
| `permission.read` | L | `permission.assign/revoke` | C |
| `account.sessions.manage` | L | `security.manage` | H |
| `account.activity.read` | L | `account.passkeys.manage` | M |
| `account.mfa.manage` | M | `account.password.change` | M |
| `account.escrow.enroll` | M | `member.reset_mfa/reset_passkeys` | H |
| `member.revoke_sessions` | M | | |
| `import.menu.view` | L | `import.execute` | M |
| `export.menu.view` | L | `export.execute` | H |
| `export.encrypted` | H | `export.plaintext` | C |
| `settings.menu.view` | L | `preferences.read/update` | L |
| `audit.read` | M | `audit.export` | H |
| `logs.menu.view/read` | M | `logs.export` | H |
| `logs.manage_retention/manage_storage` | C | `settings.registration.manage` | C |
| `escrow.manage` | C | `escrow.recover_member` | C |
| `backup.menu.view` | L | `backup.read` | M |
| `backup.run` | H | `backup.manage/download` | C |

Database backups (ADR-019) are instance-wide: one dump holds every organization. `backup.run`, `backup.manage` and `backup.download` need step-up. Owners hold all five; Admin gets menu, read and run; Auditor gets menu and read; an organization gives `backup.manage` or `backup.download` to a custom role.

Naming decision: reveal and copy of a password use `item.reveal` / `item.copy` (field-specific: `custom_field.reveal` / `custom_field.copy`). There are no separate `password.*` permissions.

The `account.*` permissions are self-service (own scope, section 14). `session.read`, `session.revoke`, `session.revoke_all`, `device.read`, `device.remove`, `security.read` and `security.menu.view` were registered but never enforced; they were retired in favour of the `account.*` family.

## 5. Policies

Stored per organization (and instance-wide for registration methods): require MFA, recent authentication for reveal, disable plaintext export, disable external sharing, maximum share duration, maximum session lifetime, clipboard timeout, minimum master-password length. Policies can only restrict; they never grant.

## 6. Step-up authentication

Required for: password reveal (when policy says), vault or plaintext export, recovery, security changes, passkey add/remove, role and permission changes, external sharing, ownership transfer, changing registration methods. Satisfied by passkey, password re-entry, or MFA within a configurable window; each use is audited.

The web app asks for the password **only when the server wants it**: it tries the action, and on `STEP_UP_REQUIRED` asks in a popup and tries again (a confirmation counts for five minutes; `GET /auth/step-up` says until when). Destructive actions always ask "are you sure?", and that same popup takes the password when it is due ([ADR-010](adr/010-everyday-administration.md)).

## 7. Enforcement strength

| Control | Enforced by |
|---|---|
| Access to ciphertext, membership, expiry, revocation | Server (authoritative) |
| Ability to decrypt | Cryptography (key envelopes) |
| Field-level reveal/copy in the MVP | Server policy + UI (not cryptographic; see README §12) |

## 8. Permission simulator

In a person's panel in Administration → Users, **Check access** picks a permission and asks `POST /authz/simulate`. The engine returns `ALLOWED | DENIED | STEP_UP_REQUIRED` with the trace (which grants matched, which denies applied, which policy blocked); the panel says it in words ("Allowed through the Auditor role", "Denied by a rule of their own") and keeps the trace under Show details. It reads no secret values.

## 9. Required tests

User A cannot access User B; viewer cannot edit; editor cannot reveal; revoked and expired grants deny; explicit deny beats allow at any scope; inheritance works down the chain; field permissions work; organization isolation; team permissions; temporary grants expire; permission changes invalidate caches. These are the Phase 7 gate and run on every PR.

## 10. Roles and the menu

**Roles.** A role is a named set of organization-level permissions (`Role`, `RolePermission`, `MemberRole`). Every active member has the built-in **Member** role (use the app, manage your own account); administrators give others more, either a built-in role (**Auditor**: read the audit log and see who has which role; **Admin**: everything assignable except critical permissions) or a custom role. Built-in roles are re-synced from `apps/api/src/rbac/system-roles.ts` at startup, so editing them in the database has no lasting effect. The one exception is the self-service part of the Member role (section 14): an organization may switch those permissions, and the sync keeps its choice. Organization owners (the `Membership.isOwner` flag) hold every organization permission and are not part of the role model.

**How a role enters the algorithm.** A role does not add a second kind of decision. For a person, each role they hold becomes an `ALLOW` grant at the organization scope for each permission in it (in the trace as `role:<id>`), exactly like an individual grant. Section 3 is unchanged: an explicit `DENY` beats a role, and no grant means denied.

**Keys in roles (ADR-018).** A role may hold `item.*`: it says *what* a person may do with keys, and owning or sharing a vault says *where*. Both must allow it, so a role never opens a vault. Every `item.*`, every menu, `dashboard.view.own` and `vault.create` sit in the Member role, and an organization may take them out. Each Settings section has a *see* permission (`settings.<section>.view`) next to its *change* permission.

**What a role can never hold.** Permissions that open vault contents come from sharing a vault, which needs a key envelope the administrator does not have. Roles are handed out by administrators, so they may not carry `vault.`, `folder.`, `item.`, `template.`, `custom_field.`, `sharing.` or `export.` permissions (the `*.menu.view` ones, which only show a menu, are fine). `POST /roles` and `PATCH /roles/:id` reject them with `NOT_ASSIGNABLE`.

**A person's own rules (ADR-017).** A rule may *Deny* any permission, vault contents included. It applies in every vault the person opens, their own personal vaults too, and wins over owning or sharing. An *Allow* may not name vault contents (`USE_SHARING`); only menus and `vault.create` are fine. Creating a vault always needs `vault.create`, the first one included. A Deny on `item.reveal` or `item.copy` hides showing and copying passwords in the app. The server never sees a password, so that one is a stop in the app, not a cryptographic one.

**No escalation.** Putting a permission into a role, or giving someone a role that holds it, needs you to hold that permission yourself (`ESCALATION`); you cannot give yourself more roles (`SELF_ESCALATION`). All role changes need step-up (`role.create`, `role.update`, `role.delete`, `role.assign` are critical) and are audited.

**The menu is data.** Menus, sub-menus, tabs and actions are rows of `Resource` (adjacency list: `parentId`, `type` MENU / SUBMENU / TAB / ACTION, `route`, `icon`, `sortOrder`, the `permission` that decides it, `access` VIEW / MANAGE, `scope` ORG / VAULT). The set is versioned with the code (`resource-tree.ts`) and written to the database at startup; nodes that disappear from the code are switched off. `GET /me/manifest` evaluates the person's permissions (organization level for `ORG` nodes, the vault they are working in for `VAULT` nodes), keeps what they may use, and drops headings left empty. The web app builds its sidebar and its buttons from that answer and refreshes it when the vault changes, when the tab is focused and every minute. A page that is not in the menu sends the person to the first page that is.

**What the tree holds today.** Overview (`/dashboard`), Vault (`/vault`, with its tabs and actions), All vaults (`/vaults`, decided like the vault menu), Import/Export (`/transfer`), Tools with Generator (`/generator`, every member), Administration with Audit, Users and Roles, Settings, and Your account. Rules for one person (an extra `ALLOW`, or a `DENY` that always wins) live in that person's panel under Users, behind the actions `admin.users.action.rules_read` (`permission.read`), `rules_add` (`permission.assign`) and `rules_remove` (`permission.revoke`); the old Access page (`/access`) opens Users ([ADR-009](adr/009-permissions-when-adding-people.md)). Inside the vault, the Templates, Recycle bin and Vault settings nodes decide the header buttons and the recycle bin entry of the folder pane.

**The menu is a convenience, not the lock.** Every route still checks the permission itself (`AccessService.require` / `requireOrg`, or `@RequireResource(key)` which looks the key up and runs the same check), so hiding a button never protects anything and showing one never grants anything.

**What the server cannot enforce.** Items are encrypted in the browser, so the server cannot stop a client from displaying data it already has. The actions `vault.items.action.view_decrypted` and `...copy` therefore map to `item.read`: without it the server does not send the ciphertext or the key at all; with it, whether the app offers a "Show" button is up to the menu. Plaintext export is the exception that is enforced server-side (`export.plaintext`, step-up).

## 11. Folder and item shares

A shared folder or item gives each recipient grants at that folder or item (`scopeType` `folder` or `item`): **Read only** is `folder.read` and `item.read`; **Read and edit** adds `item.create`, `item.update`, `item.history_read` and, for folders, `folder.create`. Recipients never get delete, purge or sharing permissions. The sharer must hold every permission they give at that place (no escalation). An optional expiry is enforced by the server.

Membership: a vault's owner and the people holding a vault key envelope are members of the whole vault. Someone holding a scope envelope is a member only of that folder or item and what is inside it; anything else in the vault answers 404 as for a stranger. The vault-wide feed (`/changes`) stays members-only; recipients read their shares through `/shared-with-me`.

## 12. Several vaults and template libraries

- **`vault.create`** is an organization permission in the Member role (so everyone has it), and the one `vault.*` permission a role may carry: a new vault is empty and only its creator holds its key. An administrator withdraws it with a DENY grant. The first vault is always allowed.
- **`vault.delete`** belongs to the owner only and needs a step-up (a fresh account password) every time; a grant to someone else is not enough.
- **Template libraries.** A personal library gives its owner the owner's rights. The organization's library has no owner: anyone in the organization who holds its key gets `vault.read`, `template.read` and `sharing.read` on it; people with the organization permission **`org_template.manage`** (owners and the Admin role) also get `template.manage`, `vault.update`, `sharing.create` and `sharing.revoke` there. Membership must still be active: a suspended or removed member gets `404` at once. Item and folder permissions are refused in a library (`409 VAULT_KIND`).
- **`templates.menu.view`** shows the Templates page; every member has it.
- **Template copies.** Adding a template to a vault needs `template.manage` or `item.create`, because making an item from a library template stores its copy there.

## 13. Managing users

- **Administration → Users** needs `member.read` to see people. Actions: `member.reset_mfa` and `member.reset_passkeys` (high risk), `member.revoke_sessions`, `member.suspend` (also reactivates), `member.remove`, `member.invite` (links). The Admin role has them; owners have them all.
- **Step-up:** resetting two-step verification or passkeys, suspending and removing need the administrator's password within the last five minutes.
- **Guards:** nobody acts on themselves here (they use Your account, section 14), only owners act on owners, owners are never suspended or removed, and removal needs a suspension first (or a person who never joined).
- **Roles when adding people:** Add user has three steps (details, permissions, review). `roleIds` on `POST /users` and `POST /invitations` need what Change roles needs: `role.assign` with a recent password, roles of this organization other than Member (`BASELINE_ROLE`), and nothing the giver does not hold (`ESCALATION`). They are checked before anything is created. An invitation keeps the roles and who chose them, and gives them at acceptance only as far as that person still can ([ADR-009](adr/009-permissions-when-adding-people.md)).
- **Temporary passwords:** creating someone with a temporary password, or setting a new one before their first sign-in, needs `member.invite` and the `admin_created` registration method. After the first sign-in nobody but them can change it (`409 NOT_PENDING`).
- **Sign-in details are bound to who saw them:** a temporary password, or an activation or invitation link that was shown to an administrator instead of emailed, opens an account only if that administrator could give it everything it holds when it is used: its roles (with `role.assign`) and its organization Allow rules, scheduled ones included. Otherwise the account stays pending (`403 CREDENTIAL_NOT_TRUSTED`) until someone who can give that access issues new details; a shown invitation link gives only the roles both its giver and the person who saw it could give. Emailed links are not limited this way. Accounts with only the Member role are unaffected; any `member.invite` holder can still activate those.
- **What is not possible:** resetting someone's password or reading their data. The password never reaches the server and is what unlocks their keys; recovery goes through the person's own Recovery Key or, if they joined it, recovery escrow.

## 14. Own and any (self-service)

Decision record: [ADR-007](adr/007-own-and-any.md).

Every account-security capability has two halves:

- **Own.** It acts on the signed-in person's own account, through routes that take no user id. There is nobody else they could reach, so no further ownership check is needed.
- **Any.** It acts on someone else, by id, and never on yourself (`400 NOT_SELF`).

| Capability | Own | Any |
|---|---|---|
| Passkeys | `account.passkeys.manage`: register, remove | `member.reset_passkeys`: remove all (never add) |
| Authenticator app | `account.mfa.manage`: set up, turn off | `member.reset_mfa`: reset (never set up) |
| Sessions | `account.sessions.manage`: end one, end all others | `member.revoke_sessions` |
| Password and vault passphrase | `account.password.change` | nobody: the password never reaches the server |
| Recovery escrow | `account.escrow.enroll`: join, leave | `escrow.recover_member` |
| Activity | `account.activity.read`: what you did and what was done to your account | `audit.read`: everything |

- **Evaluation.** `AccessService.requireSelf` runs the normal organization evaluation: roles, grants, and an explicit DENY wins. A refusal is `403 SELF_SERVICE_OFF` ("Your organization manages this for you"). Signing out of the session in use is always allowed. So is the setup that `MFA_REQUIRED` forces at sign-in (`POST /auth/mfa/enroll`, before any session exists), so nobody can be locked out.
- **Restricting at role level.**
  - The self-service permissions are in the Member role by default. `PATCH /roles/:id` on the Member role may switch only those; anything else, or a rename, is `403 SYSTEM_ROLE`.
  - The change bumps everyone's menu version and is audited as `role.update` with `added` and `removed`.
  - `Role.seededPermissions` remembers which defaults were applied, so a permission taken out stays out after a restart, and one added to the code later is seeded once.
- **Exceptions.** To give a right back to chosen people, put it in a custom role. To take it from one person, add an organization-scope DENY grant. The Admin role keeps the self-service permissions, so administrators always manage their own sign-in; owners hold every organization permission. The Auditor role's self-service follows the Member role.
- **Nobody adds for someone else.** A passkey or an authenticator app is made on the person's own device during a ceremony bound to their session. The administrative side can only take them away.
- **Menu.** The `account` node (`/account`, "Your account") has no permission of its own: everyone has the page. Its actions `account.action.passkeys`, `.mfa`, `.sessions`, `.password`, `.escrow` and `.activity` follow the permissions above. When one is missing, the page shows "Managed by your organization" in place of the buttons.

## 15. Organization figures, icons, sharing rules and template files

- **Organization figures** (`overview.action.org_stats`, `member.read`): counts of people, sign-in and sharing on the dashboard; sign-in failures only with `audit.read`. Nothing from a vault.
- **Icons** (`org_icon.manage`, M; in the Admin role): the organization's icon library in Settings → Icons (`settings.action.icons`). Everyone may use the icons.
- **Sharing rules:** creating one needs `sharing.create` in its vault; each share it makes is an ordinary item share, checked like any other. A rule is its creator's alone (others get 404).
- **Template files** (`templates.export` L, `templates.import` M): in the Member role by default and switchable there (like self-service, the organization's choice sticks); a per-person Deny rule blocks one person; importing into the organization's library also needs `org_template.manage`. `templates.action.export` / `templates.action.import` drive the buttons.

## 16. Organization settings

Each section of Settings follows a permission, through a role or a person's own Allow or Deny rule ([ADR-011](adr/011-organization-settings-and-branding.md)):

| Section | Permission | Menu action |
|---|---|---|
| Organization (time zone, date format, locale, clipboard) | `organization.update` (H, step-up) | `settings.action.organization` |
| Who can register | `settings.registration.manage` (C, step-up) | `settings.action.registration` |
| Recovery escrow | `escrow.manage` (C, step-up) | `settings.action.escrow` |
| Branding and display | `settings.branding.manage` (M, new) | `settings.action.branding` |
| Security (password length, sign-in attempts, origins, addresses, auto-lock limit) | `security.manage` (H, step-up) | `settings.action.security` |
| Data retention | `logs.manage_retention` (C, step-up) | `settings.action.retention` |
| Icons | `org_icon.manage` (M) | `settings.action.icons` |

Everyone may read the public settings (name, look, formats, password length); the allowed origins and addresses are shown only to those who may change them.

**Allowed addresses** apply to every request, sign-in included, before any other check. Exceptions:

- health checks, and the sign-in page's name and look, stay open;
- the person saving the list must be inside it;
- `IP_ALLOWLIST_DISABLED=true` in the environment turns it off.

Ending someone's sign-in lock (after too many wrong passwords) is `admin.users.action.unlock_sign_in`, with the same permission as signing people out (`member.revoke_sessions`). See [ADR-012](adr/012-sign-in-protection.md).
