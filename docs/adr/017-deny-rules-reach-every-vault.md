# ADR-017: Deny rules reach every vault, and vault creation always asks

**Status:** Accepted
**Date:** 2026-10-14
**Deciders:** Organization owner (product), maintainers (security)

## Context

- **Bug.** A Deny rule on `vault.create` did not stop someone creating a vault. The API exempted each person's *first* vault from the check, and the person tested had no vault yet.
- **Request.** Owners want finer control than menus: to stop one person adding keys, deleting them, showing or copying passwords, sharing, and so on, in vaults and elsewhere.
- **What already existed.**
  - The server accepted a Deny rule on any permission.
  - A Deny never reached a personal vault, though. Those belong to no organization, so the organization was not part of their permission chain.
  - The web app's rule list hid all vault-content permissions.
  - Showing and copying passwords were tied to `item.read`. A Deny on `item.reveal` or `item.copy` therefore changed nothing.

## Decision

- **Creating a vault always asks for `vault.create`, the first one included.**
  - Everyone has it through the Member role; a Deny rule takes it away.
  - Someone in no organization has nobody to set rules for them, so they are not checked.
- **The app follows the same rule.**
  - A new menu action, `vaults.action.create`, hides every "New vault" and "Create a vault" button, and the finder's "New vault".
  - The first-vault screen says the organization does not allow it, and suggests asking for a share.
- **A person's organization rules apply in every vault they open, their own personal vaults included.**
  - The vault check's chain now ends with the person's organization when the vault has none. Organization rules are per person, so this only ever adds that person's own rules.
  - A Deny wins over owning the vault or having it shared.
- **Deny can name anything. Allow still cannot give access to vault contents.**
  - An Allow on `vault.*`, `item.*`, `folder.*`, `template.*`, `custom_field.*`, `sharing.*` or `export.*` is refused (`USE_SHARING`). The exceptions are menus (`*.menu.view`) and `vault.create`. Access to contents comes from sharing, which carries the key.
  - In the rule picker, every permission is listed by area (Overview, Vaults, Keys, Folders, Templates, Sharing, Import and export, People, Settings, …), in words with its key.
  - Under Allow, content permissions are greyed out, with the reason.
- **Rules about things the browser decides.**
  - The server never sees a password, so it cannot stop one being shown or copied.
  - The menu hides "Show passwords" and "Copy passwords" when the person has a Deny on `item.reveal` or `item.copy`, so the app no longer offers them.
  - This is a stop in the app, not a cryptographic one: anyone who can read a key can still read it with other tools.
- **The access check explains these rules.**
  - For a vault-content permission checked at the organization, it says either "denied in every vault this person opens" or "decided in each vault, by owning it or by what was shared".

## Consequences

- Owners can take any single action away from one person: creating vaults, adding, editing or deleting keys, folders, sharing, export, history, and showing or copying passwords. The rule applies in all of that person's vaults at once.
- There is one extra lookup (the person's organization) on checks inside personal vaults.
- To revisit: Deny rules scoped to one vault (the engine supports `vault` scope; the rule panel offers only the organization today).
