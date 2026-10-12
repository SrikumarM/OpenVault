# ADR-009: Roles when adding people, per-person rules on the user, and saying why a session ended

**Status:** Accepted
**Date:** 2026-10-12
**Deciders:** Organization owner (product), maintainers (security)

## Context

The owner raised three things after using the Users page:

1. **"While creating a user I need to choose a role as well."** Roles could only be given after someone joined, with Change roles. A cloud console attaches permissions while creating the user.
2. **"What is Access for?"** Administration → Access was a separate page for rules on one person (an extra `ALLOW`, or a `DENY` that always wins) and a simulator. It sat next to Users and Roles as its own menu entry, with its own permission (`organization.menu.view`) that showed nothing else. Auditors could open it but not change anything there.
3. **"A Member clicked Import/Export and was signed out."** The audit log showed an owner had used Sign out everywhere on that member minutes before. The member's open tab learned this at its next request and fell back to the sign-in screen without a word. The vault's auto-lock lands on the same screen, as "Vault locked", which looks alike.

## Decision

1. **Add user has three steps: User details → Permissions → Review and create.**
   - `POST /users` and `POST /invitations` take `roleIds`.
   - Giving roles needs what Change roles needs: `role.assign` with a password confirmed within five minutes, the organization's roles only (never the Member role, which everyone has), and nothing in them the giver does not hold (`ESCALATION`).
   - Everything is checked **before** anything is created, so a refusal leaves no half-made account. Roles are written in the transaction that creates the membership.
   - Someone who may add people but not give roles (the Admin role, by default) sees the Member role only, with a note saying who can add more.
2. **Invitations remember the roles and who chose them** (`Invitation.payload: { roleIds, givenBy }`). They are given when the invitation is accepted, as far as the person who chose them can **still** give them then. A pending invitation from someone who has since lost `role.assign`, or left, joins the person as a Member. A renewed link keeps the roles and the original chooser.
3. **Per-person rules move into the person's panel in Users.** It has a Permissions section with three parts:
   - **Roles.**
   - **Extra rules:** `permission.read` to see them; `permission.assign` / `permission.revoke` with step-up to change them.
   - **Check access:** the simulator, answering in words, for example "Allowed through the Auditor role" or "Denied by a rule of their own".

   The changes to the menu:
   - The Access entry is gone, and `/access` opens Users.
   - `organization.menu.view` is retired: removed from roles and grants by migration.
   - Three manifest actions (`admin.users.action.rules_read/rules_add/rules_remove`) drive the buttons.
4. **A session that ended says why** to whoever still holds its cookie.
   - `Session.endReason` is set wherever a session is ended:
     - `signed_out`, `ended_by_you`
     - `admin`, `suspended`
     - `password_changed`, `recovered`
     - `idle`
   - `expired` is derived.
   - `401 UNAUTHENTICATED` keeps its code and adds `details.reason`.
   - The sign-in screen turns it into a sentence such as "An administrator signed you out. Sign in again to continue."
   - The "Vault locked" screen says whether the vault locked after N minutes without activity, or while the window was in the background, and that you are still signed in.

## Options considered

### Roles at creation

- **A. Same rules as Change roles, checked up front (chosen).** One mental model, no new permission, no escalation path.
- **B. Let `member.invite` give roles.** Rejected. An Admin could create an account with roles they cannot give to an existing person, and then sign in to it with the temporary password.
- **C. Create first, then assign in a second request.** Rejected. A refusal would leave a pending account without the roles the administrator meant to give.

### Invitations

- **Check the inviter again at acceptance (chosen)** instead of trusting the decision made when inviting. The cost is one permission lookup at sign-up. It closes the gap where a demoted administrator's invitation keeps handing out roles for seven days.

### Access page

- **Fold into the user (chosen),** the way cloud consoles keep inline policies on the user's own page.
- **Rename and explain the page.** Rejected: it still splits one person's permissions across two pages.

### End reasons

- **A column on `Session` (chosen).** Every revocation already writes the row, so this adds no reads.
- **An event stream or notification to the open tab.** Rejected for now. More moving parts, and the tab still has to handle the case where it was closed.

## Consequences

- An owner can create a person with their roles in one go. The audit log records `role.assign` with `via: "create"` or `via: "invitation"`, and `roles` on `member.create`, `member.invite` and `auth.register.invite`.
- One person's whole permission picture is in one panel.
- People are no longer silently dropped on the sign-in screen. The reason is shown only to the holder of that session's cookie; a stranger's token gets no details.
- An open tab still learns of a sign-out only at its next request.
- **To revisit:**
  - pushing the sign-out to open tabs;
  - roles on activation links that outlive the giver, which are kept like any role given to an existing person;
  - teams.
