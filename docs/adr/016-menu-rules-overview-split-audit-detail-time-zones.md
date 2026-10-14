# ADR-016: Menus as personal rules, own and organization Overview, full audit events, and time zone tags

**Status:** Accepted
**Date:** 2026-10-14
**Deciders:** Organization owner (product), maintainers (security, design)

## Context

- **Sharing could not be turned off for one person.** The Sharing pages and the Generator were gated by `dashboard.view`, the permission behind Overview. A personal rule on `sharing.menu.view` therefore had no effect, and the extra-rules list hid every `sharing.*` permission, menus included.
- **Overview needed two separate controls.** Organization figures followed `member.read`, so the only way to show them was to also show the people list. Owners want the two separately: your own figures, and the organization's.
- **Audit details were thin.** Expanding an audit row showed only its raw `detail` JSON, and only when there was any.
- **Times had no zone.** Every time is shown in the organization's time zone, but only people who can open Settings see which zone that is.

## Decision

### Menus are personal rules

**Which page follows which permission:**

| Page | Permission |
|---|---|
| Shared with me | `sharing.menu.view` |
| Shared by me | `sharing.menu.view` |
| Generator | `generator.menu.view` |

**What a personal rule may name:**

- Allowed: any `*.menu.view`, and `vault.create`.
- Refused with `USE_SHARING`, as before: anything that opens vault contents.

  These are `vault.*`, `folder.*`, `item.*`, `template.*`, `custom_field.*`, `sharing.*` and `export.*`.
- The same rule applies to roles. The server uses one function for both, `isContentPermission`, and the web app's rule list follows it.
- **Effect:** a Deny on `sharing.menu.view` hides both Sharing pages for that person.

### Overview: own and organization

**Permissions:**

- `dashboard.view` becomes `dashboard.view.own` (L), which opens Overview with your own figures.
- `dashboard.view.org` (M) is new. It shows the organization figures and is checked by `GET /admin/overview`.

**Default holders:**

| Permission | Who has it |
|---|---|
| `dashboard.view.own` | Member role (everyone) |
| `dashboard.view.org` | Auditor and Admin roles; owners |

**Where Overview tiles link:** to Users only for people who may open Users, and to the audit log only for those who may read it.

**Migration `20261025090000_dashboard_permissions`:**

- Renames `dashboard.view` to `dashboard.view.own` in custom roles and personal rules.
- Gives `dashboard.view.org` to every custom role and organization-level rule that had `member.read`, with the same effect (allow or deny). People keep seeing exactly what they saw before.
- Built-in roles are brought into line with the code at startup.

### Audit events in full

**API:** `GET /audit` also returns `actorId`, `hash` and `prevHash`.

**Expanded row:** every row can now be expanded, and shows:

- **When:** in the organization's time zone with its tag, plus UTC and how long ago.
- **What:** the action in words, its key and its category.
- **Result:** the outcome, with what it means.
- **Who:** email and user id.
- **About:** what the event concerns, in words and as the raw resource.
- **From:** the IP address, and the browser and device when the event recorded them.
- **Chain:** the event's place in the tamper-evident chain (its hash and the previous one).
- **Details:** the event's details as labelled rows, with the raw JSON of the whole event below and a "Copy as JSON" button.

### Time zone tags

- **Helper:** `timeZoneInfo(zone, at)` gives the zone and its offset at that moment (summer time included), such as "UTC+5:30".
- **`<TimeZoneTag>`:** a small pill showing the offset, with the zone named on hover. Its `full` form also shows the zone's name.
- **`<When>`:** a time followed by its tag.
- **Where tags appear:**
  - the audit log's Time column (`full`, once, in the header);
  - item history versions;
  - recycle bin entries;
  - notifications;
  - a person's sessions;
  - the "last synced" time on sharing rules;
  - Overview's "Counted at";
  - the copied sign-in instructions for a temporary password, which name the zone in words.
- **Dates without a time** carry no tag.

## Consequences

- Owners can switch the Sharing and Generator menus, and organization figures, for one person at a time.
- Code or scripts that granted `dashboard.view` must use `dashboard.view.own`.
- An event that was sealed into the chain earlier still verifies: only the read model changed.
