# ADR-018: Roles control keys, every menu, and each Settings section

**Status:** Accepted
**Date:** 2026-10-14
**Deciders:** Organization owner (product), maintainers (security)

## Context

- **What owners want.** They want to control, through roles, what people may do with keys (`item.*`), which menus they see, and which Settings sections they can see or change.
- **Keys.** Roles could not hold any `item.*` permission: a role was never allowed to open vault contents.
- **Menus.** The Member role's menus were fixed in the code, so a menu could only be taken away one person at a time, with a Deny rule.
- **Settings.** A section showed only to those who could change it. There was no way to see a section without being able to change it.

## Decision

### Keys: a role says *what*, owning or sharing says *where*

- **Roles may hold `item.*`.** Both must agree before a person can act on a key in a vault:
  1. the vault grants it, because they own the vault or it was shared with them at a level that includes it;
  2. one of their roles has it.

  The server checks both (`AccessService.require` and `vaultPermissions`).
- **No role opens a vault.** A role holds no key, so nobody reaches a vault they do not own or have not been given. The new test checks this: a member with a "Key writers" role still gets 404 in someone else's vault.
- **Who has these permissions by default:**
  - every `item.*` is in the Member role, so nothing changes until an organization takes one out;
  - owners hold them all;
  - Admin gets them through its role.
- **Showing and copying passwords.** "Show passwords" and "Copy passwords" follow `item.reveal` and `item.copy` in the person's roles, as well as Deny rules (ADR-017).
- **The access check explains it.** A key action that no role allows reads "None of their roles allow this, so they cannot do it in any vault, even their own."
- **Personal rules stay as they were.** An Allow rule still cannot name a key permission (that comes from roles or sharing), and a Deny can.

### The Member role: more of it can be switched

An organization may now take these out of the Member role (and give them back to some people through another role), as well as self-service and template files:

- every menu (`*.menu.view`), Settings included;
- your own Overview (`dashboard.view.own`);
- `vault.create`;
- the Generator;
- every `item.*`.

Each is put in once by default and the organization's choice then stands (`seededPermissions`).

### Settings sections: see, or change

- **New permissions.** There is one "see" permission (L) per section:
  - `settings.organization.view`
  - `settings.branding.view`
  - `settings.security.view`
  - `settings.retention.view`
  - `settings.icons.view`

  The registry maps each section to its "see" permission (`SECTION_VIEW`).
- **When a section shows.** With either its "see" or its "change" permission. With "see" only:
  - its settings are read-only ("You can see this setting but not change it");
  - the cards that change things (registration, escrow, auto-lock limit, background lock, audit retention) are hidden;
  - Icons lists the icons without add, rename or delete.
- **Changing** still takes the section's own permission:

  | Section | Permission to change |
  |---|---|
  | Organization | `organization.update` |
  | Branding and display | `settings.branding.manage` |
  | Security | `security.manage` |
  | Data retention | `logs.manage_retention` |
  | Icons | `org_icon.manage` |

- **What `GET /settings` sends.** A setting's value goes only to those who may change it or see its section (public settings, as before, to everyone).
- **Defaults.** Auditor and Admin get all five "see" permissions; owners hold everything.

### The role editor

- Permissions are grouped by area: Overview, Vaults, Keys, Folders, Templates, Sharing, Settings, People, and so on.
- Each is written in words, with its key underneath.
- The filter matches either the words or the key.

## Consequences

- An organization can, for example, take "Copy passwords" out of the Member role and give it back only to a "Support" role. Or it can hide Sharing for everyone except one team. Or it can let auditors see the Security settings without changing them.
- A key action now checks the person's roles. That is one more query per check, inside vaults of people who belong to an organization.
