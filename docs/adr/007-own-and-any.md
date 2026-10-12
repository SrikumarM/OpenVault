# ADR-007: Own and any — self-service account security

**Status:** Accepted
**Date:** 2026-10-10
**Deciders:** Organization owner (product), maintainers (security)

## Context

Passkey registration, the authenticator app, sessions, the password and recovery escrow lived on the Settings page. That page mixed two different things:

- the signed-in person's own sign-in security;
- the organization's policy.

Administration → Users (ADR-006 follow-up) then added administrator actions on other people: reset two-step verification, remove passkeys, sign out everywhere. Those actions came with a `NOT_SELF` guard, which pointed people back to Settings for their own account.

The owner asked for three things:

1. Passkey registration belongs to each user's own entry under Users. A person registers passkeys for themselves; nobody registers them for someone else.
2. Whether people may do this must be restrictable **at role level**, with an extra "own" check.
3. The same own-versus-others rule should apply wherever it fits.

Forces:

- **Zero knowledge.** The server never sees a password, and a passkey or TOTP secret is made on the person's own device. "Do it for someone else" is impossible for adding and only possible for removing.
- **The existing RBAC engine.** Roles, grants, explicit DENY and step-up already decide everything at the organization scope. A second mechanism would drift.
- **The built-in Member role.** It applies to everyone and was re-synced from code at every start, so an organization could not change it.
- **Dead permissions.** `session.read`, `session.revoke`, `session.revoke_all`, `device.read`, `device.remove`, `security.read` and `security.menu.view` were registered but never enforced.

## Decision

**1. Every account-security capability gets two permissions:**

- an **own** permission acts on the signed-in person's own account through routes that take **no user id**;
- an **any** permission acts on **someone else** by id and **never on yourself** (`400 NOT_SELF`).

| Capability | Own (self-service) | Any (administration) |
|---|---|---|
| Passkeys | `account.passkeys.manage` (register, remove) | `member.reset_passkeys` (remove all, never add) |
| Authenticator app | `account.mfa.manage` (set up, turn off) | `member.reset_mfa` (reset, never set up) |
| Sessions | `account.sessions.manage` (end one, end all others) | `member.revoke_sessions` |
| Password and vault passphrase | `account.password.change` | none: impossible by design |
| Recovery escrow | `account.escrow.enroll` (join, leave) | `escrow.recover_member` |
| Activity | `account.activity.read` (what you did, and what was done to your account) | `audit.read` (everything) |

**2. "Own" is structural, not a runtime comparison.**

- The own routes (`/auth/passkeys/*`, `/auth/mfa/*`, `/auth/sessions/*`, `/auth/account-password/change`, `/auth/passphrase/change`, `/escrow/enroll`, `/account/*`) act on `req.session.userId` and have no parameter that could name anyone else. A body that tries (`{ userId }`) fails strict validation.
- `AccessService.requireSelf(userId, permission)` runs the normal evaluation (role, grant, DENY wins). A denial comes back as `403 SELF_SERVICE_OFF` ("Your organization manages this for you").
- Registering a passkey stays session-bound, so the WebAuthn ceremony and its challenge belong to the caller.

**3. Role-level restriction comes from a partly editable Member role.**

- Self-service permissions are in the Member role by default. `PATCH /roles/:id` on the Member role may switch **only** those permissions (`editableIn(key)`). Anything else, or a rename, is `403 SYSTEM_ROLE`.
- `Role.seededPermissions` records which defaults were already applied. At the next start, a self-service permission the organization took out stays out, and one added to the code later is seeded once.
- To give a self-service right back to chosen people, an administrator adds it to a custom role. To take it from one person, they add an organization-scope **DENY** grant.
- The **Admin** role keeps the self-service permissions, so administrators are never locked out of their own sign-in. Owners hold every organization permission.
- The **Auditor** role's self-service follows the Member role.

**4. Forced enrollment is not self-service.**

- When `MFA_REQUIRED` is on, a person without a second factor must set up the authenticator at sign-in through `POST /auth/mfa/enroll`, before any session exists.
- This flow ignores `account.mfa.manage`, so removing that permission can never lock anyone out.

**5. Retired permissions.**

- The seven dead permissions above are removed from the registry.
- The migration deletes them from roles and grants.
- `ensureOrgRoles` drops any permission the code no longer knows, from every role.

## Options considered

### A. Own/any permission pairs evaluated by the existing engine, with a partly editable Member role (chosen)

| Dimension | Assessment |
|---|---|
| Complexity | Low. One helper (`requireSelf`), one column, about 40 lines in role sync and update. |
| Cost | No new infrastructure. |
| Scalability | Same as today: one evaluation per request. |
| Team familiarity | High. Same roles, grants, DENY and manifest as everything else. |

**Pros:**

- One engine.
- Role-level, person-level (DENY) and custom-role restriction all work the same way.
- Visible in the simulator and the manifest.
- Each restriction is audited as `role.update`.

**Cons:**

- The Member role is now partly mutable, which needs the `seededPermissions` bookkeeping.

### B. A resource-ownership condition on generic permissions (`passkey.manage` with `scope: own | any`)

| Dimension | Assessment |
|---|---|
| Complexity | High. The engine would need conditions (ABAC) and every route would need an owner resolver. |
| Cost | Engine change, new grant shape, migration of grants. |
| Scalability | Fine. |
| Team familiarity | Low. A new concept in the engine. |

**Pros:**

- One permission name per capability.

**Cons:**

- Conditions are easy to get subtly wrong.
- The "any" side here never applies to yourself and never adds, so the two sides are not one permission with two scopes.
- The two sides need different step-up and risk levels.

### C. Organization policy toggles ("members may register passkeys: yes/no") in Settings

| Dimension | Assessment |
|---|---|
| Complexity | Low. |
| Cost | Low. |
| Scalability | Fine. |
| Team familiarity | High. |

**Pros:**

- Simple to explain.

**Cons:**

- All or nothing: no role-level or per-person exceptions.
- A second authorization mechanism beside RBAC.
- Invisible to the simulator and the manifest.

## Trade-off analysis

**Option A over B.** We give up a single permission name per capability. In return we avoid an engine change, and the two sides keep honest, different semantics (own adds and removes; any only removes and never targets yourself).

**Option A over C.** We give up a single toggle. In return, restriction works at the role level (as asked), per person, and through the same audit and simulator.

**Cost of the editable Member role.** The role is now partly mutable, so the sync needs to remember what it seeded. That logic is about ten lines and covered by a test that restarts the sync.

## Where own and any applies across the app

| Area | Own | Any | Notes |
|---|---|---|---|
| Your account (`/account`) | all self-service rows | — | The own-scope page; the rail footer and top-bar avatar open it. |
| Administration → Users (`/access/users`) | your row opens the same own controls | other rows show reset / remove / sign out only | One component, two scopes. |
| Vaults | vaults you own; vaults shared with you via an envelope | none | Administrators never get vault contents (zero knowledge). |
| Templates | My templates (personal library) | Organization templates (`org_template.manage`) | |
| Sharing | Shared by me, Shared with me | none | |
| Audit | Your activity (`account.activity.read`) | Audit log (`audit.read`) | |
| Roles | you cannot give yourself roles (`SELF_ESCALATION`) | `role.assign` on others | |
| Notifications, preferences | own only | none | |

## UI pattern (design system: "Security row, own vs others")

- **`SecurityRow`** (`components/account-security.tsx`) is one part of sign-in security: icon tile, title, a one-line state, an actions slot, and an optional detail list. Its tone is ok, warn or neutral, and the tone only colours the icon tile. Colour is never the only cue: the state line always says it in words.
- **The own variant** (`PasskeysRow`, `AuthenticatorRow`, `SessionsRow`, `SecretsRows`, `RecoveryRows`) adds things through dialogs ("Register a passkey", "Set up"), removes things with a password prompt, and loads its own data.
- **The others variant** (`OthersSecurityRows`) uses the same rows, and its actions only take away ("Reset", "Remove all", "Sign out everywhere"). The state copy tells the administrator that only the person can add.
- **The managed state.** When the organization took the own permission away, a `Managed` chip ("Managed by your organization", with a lock icon) replaces the actions. The row stays, so people still see their state.
- **Copy rule.** Section headings say whose it is: "Your sign-in" or "Their sign-in". A one-line caption under each heading states the rule.
- **Dialogs** now render through a portal, so a dialog opened from inside the Users side panel is never clipped.

## Consequences

**Easier**

- An organization can have administrators handle passkeys or the authenticator app for everyone. It can make exceptions with a role, or take a right from one person with DENY.
- There is one place for "my account".
- Settings is now only preferences and organization policy.
- Members can see what an administrator did to their account (transparency).

**Harder**

- The Member role is no longer fully code-owned. Support has to check the Roles page when "the button is missing".

**To revisit**

- Teams: own and any by team membership.
- Delegated "help desk" scope: any, but only for people in my team.
- Regenerating backup codes as a self-service action.
- A Recovery Key re-issue for yourself.

## Action items

1. [x] Permissions `account.*` and the `SELF_SERVICE` map in `@pm/authorization`; retire the dead permissions.
2. [x] `AccessService.requireSelf`; gate passkeys, MFA, sessions, password, passphrase and escrow enrolment.
3. [x] `Role.seededPermissions` plus migration; sticky seeding in `ensureOrgRoles`; built-in update path in `PATCH /roles/:id`.
4. [x] `GET /account` and `GET /account/activity`; `account` menu node with its actions.
5. [x] Web: Your account page; own and others rows on Users; Roles page can switch the Member role's self-service permissions; Settings reduced to Preferences and Organization.
6. [x] Tests: `test/account.e2e-spec.ts`; Playwright flows moved to Your account and Users.
7. [ ] Later: teams and delegated help-desk scope.
