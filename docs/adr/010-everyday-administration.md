# ADR-010: Password on demand, restore-to, organization figures and icons, audit filters, sharing rules, template files

**Status:** Accepted
**Date:** 2026-10-12
**Deciders:** Organization owner (product), maintainers (security)

## Context

After using the app day to day, the owner asked for eleven changes. Seven needed decisions, recorded here:

1. Every "confirm with your account password" should be a popup, asked **only when needed**.
2. Restoring a key whose folder is in the recycle bin (or gone) should ask where it goes.
3. Administrators should see organization figures on the dashboard; members only their own.
4. Vaults and items should have icons, from a built-in set and from an **organization library** managed in Settings.
5. The audit log needs filters and sorting.
6. Items should be shareable by **conditions** (title, username, tag, website): a **one-time** share of what matches, saved as a rule with **Sync** for items that match later, on its own tab of "Shared by me".
7. Template fields should offer the password generator as a separate choice from "hidden", and templates should go out to a file and come back, governed by roles and per-person rules.

The rest were fixes: the recycle bin was red when open, buttons sat out of line with the Passphrase field, the generator needed a "no repeats" option, and Import/Export was a blank page for someone without a vault.

## Decision

### 1. The account password, asked when the server wants it

- **Unchanged:** the server's five-minute step-up window. A guarded action answers `403 STEP_UP_REQUIRED` when it is stale.
- **New endpoint:** `GET /auth/step-up` returns `{ validUntil | null }`.
- **The web helper `useStepUp`** (`apps/web/src/lib/step-up.tsx`) has three modes:
  - **`run(action)`:** tries the action. On `STEP_UP_REQUIRED` it asks for the password in a popup, confirms it and tries once more.
  - **`run(action, { confirm: true })`:** for what cannot be undone (deleting a role, ending sessions, purging the audit log). It always asks "are you sure?", and the same popup takes the password when it is due.
  - **`ensure()`:** asks ahead of a flow whose last step needs it (a passkey ceremony).
  - **`ask({ check })`:** always asks, because the typed password itself is needed (a new vault passphrase must differ from it).
- **Inside the popup:** a wrong password says so and the popup stays open. Too many tries say so. Popups queue instead of replacing each other.
- **Fields that stay where they are:**
  - "Current account password" in Change password (it is part of that request, not step-up);
  - the Escrow Key;
  - two-step codes.

### 2. Restore to…

- `POST /items/:id/restore` takes `{ withFolders: true }`. It brings back the item's folders that are in the bin (top-most first, **only those**: whatever else was deleted with them stays in the bin) and puts the item back in place.
- `POST /folders/:id/restore` takes the same option for a folder's parents.
- A folder erased for good above comes back at the top level, unless a shared folder there is gone (`409 SCOPE_MISMATCH`).
- **The browser** offers only places where the item can be opened again: the folders under the key it was deleted with, and the top level when that is the vault key. An item whose shared folder was erased for good can only be erased.
- **Fix:** an item shared on its own is also checked against the key its share was wrapped under.

### 3. Organization figures

- `GET /admin/overview` (`member.read`) returns **counts only**:
  - people by status;
  - online now (a live session used in the last 5 minutes) and signed in today;
  - two-step coverage;
  - invitations, temporary passwords and escrow enrolment;
  - people per role;
  - vaults, items and shares.
- Sign-in failures are added only for `audit.read`.
- The dashboard shows an "Organization" tab to those with `overview.action.org_stats`.
- Live session counts elsewhere now leave out sessions idle past the timeout (they used to look signed in until next used).

### 4. Icons

- **Built in:** a curated set, imported icon by icon.
- **Organization library:** `OrgIcon` rows, PNG only, at most 128×128 pixels and 32 KB, at most 200, managed with `org_icon.manage` (Admin role and owners).
  - The browser redraws any upload (PNG, JPEG, SVG) on a 64×64 canvas, which leaves any script in an SVG behind.
  - The server checks the PNG signature and size, and serves the picture as `image/png` with `nosniff` and `default-src 'none'`.
  - It is only ever shown in `<img>`.
- **Icons are not secret; the choice is.** Which icon a vault or an item uses (`lucide:<Name>` or `org:<id>`) is stored in its encrypted metadata.

### 5. Audit filters

- `GET /audit` and `/audit/export` take:
  - action prefixes, as categories;
  - result (now including `denied`);
  - who (an email, or `system`);
  - what it was about (`resource`);
  - a time range;
  - `order=asc|desc`, with `after` / `before` cursors.
- The CSV holds exactly what the filters show (up to 5,000 events) and records the filters in the audit event.
- `user:` resources are named by email.
- New indexes on `AuditEvent(at)`, `(actorId, at)` and `(action, at)` speed this up without touching the hash chain.

### 6. Sharing by rules

- **A rule** names a vault (or a folder subtree), conditions (title, username, tag or website: contains, is, starts with; all or any) and people with an access level and end date.
- **Encryption:**
  - The conditions are encrypted with a key derived from the **creator's Account Key** (`HKDF(AccountKey, "pm/share-rule/v1")`, bound to the rule id and revision), **not the vault key**. Rotating a vault key drops everything only the old key opens, and a rule is its creator's own.
  - Each person's key fingerprint is pinned inside the rule. A sync compares it with the key the server hands out, worked out in the browser, and never shares with a changed key until the creator checks and trusts it.
- **Matching and sharing:** the server cannot read items, so the creator's browser matches and shares each item with an ordinary item share. Sync previews what is new and shares it, one item at a time, up to 200 per run.
- **Stopping:** stopping the share for items that no longer match is offered **unchecked**. It replaces each item's key, and only the rule's people lose it. Deleting a rule leaves what it shared shared unless asked.
- **What the server keeps:** the rule, who it is for (plain, like the shares themselves) and which items it shared (`ShareRule`, `ShareRuleItem`), and it records syncs.

### 7. Template files and the generator option

- **Generator option:** `TemplateField.generator` offers the generator on a text field. A hidden field without it gets only the eye; password fields always have the generator.
- **Permissions:** `templates.export` / `templates.import`.
  - They are in the Member role by default and **switchable there** (as with self-service, a removal sticks).
  - Admins and owners have them, and a per-person Deny rule blocks one person.
  - Importing into the organization's library also needs `org_template.manage`.
- **`POST /template-transfers`** is the organization's say and the record of it, asked before the browser writes or reads the file (like the vault Import/Export). The file holds field layouts only, never values.

## Options considered

- **Password every time.** Rejected. Asking again within the five minutes the server already allows is friction without security.
- **Restoring the whole deletion batch with the item.** Rejected. "Put my key back" should not resurrect everything that happened to be deleted with its folder.
- **A server-side icon picker URL or favicons.** Rejected: external images would leak which sites a person has (and the page's CSP blocks them anyway).
- **Live rules re-evaluated by the server.** Impossible without reading items. Live rules re-evaluated by the browser on every unlock were not chosen: the owner preferred an explicit Sync.
- **Rules encrypted with the vault key.** Rejected: lost at the next vault-key rotation.
- **Template export as a plain download.** Rejected: the organization asked to govern it by role and per person.

## Consequences

- Fewer password prompts. Destructive actions still always confirm.
- Sharing by rules can share many items at once, each with its own key. Very large matches take several syncs.
- Rules are personal: another administrator cannot run someone else's rule.
- Icons are visible to everyone in the organization, so pick pictures accordingly. The server does not learn which vault or item uses which icon.
- **To revisit:**
  - background sync of rules while the creator is unlocked;
  - a list of who is online;
  - template default icons;
  - restoring a folder into a folder of your choice.
