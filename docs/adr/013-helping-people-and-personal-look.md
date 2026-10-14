# ADR-013: Helping people (rules in bulk, sessions, password reset) and a look of your own

**Status:** Accepted
**Date:** 2026-10-13
**Deciders:** Organization owner (product), maintainers (security)

## Context

The owner asked for five changes:

1. Add and remove extra rules several at a time, with one confirmation instead of one per rule.
2. Pick roles from a dropdown that stays small with 20 or more roles.
3. Make font and density each person's choice, not the organization's, and mark every setting as organization-wide or personal.
4. Add a "password reset".
5. End one of someone's sessions from the Online list, and link the dashboard's people figures to the matching lists in Users.

## Decision

- **Rules in bulk.**
  - `POST /authz/grants/bulk { userId, permissions[≤100], effect, expiresAt? }` adds several rules in one transaction, with one audit event per rule. A permission that already has the same rule is skipped. An Allow still requires holding the permission yourself; vault contents are refused.
  - `POST /authz/grants/bulk-delete { ids[≤100] }` removes several rules.
  - The panel lets you pick several permissions, or tick several rules, then asks "are you sure?" once (with the password when it is due).
- **Roles from a dropdown.** A searchable list with checkboxes (`components/picker.tsx`), also used for permissions and fonts.
- **Personal look.**
  - Font (now 23 fonts, all self-hosted) and density are kept in the person's browser (`pm.font`, `pm.density`) and applied before the first paint.
  - They are no longer organization settings; the theme stays an organization default that each person can override.
  - Every setting says who it applies to: an "Organization" or "Just you" badge on each row and card, and "Org" / "You" in the section list.
- **Password reset.**
  - The password never reaches the server and is what unlocks the person's data, so nobody can set a new one for them without destroying that data.
  - **"Reset password"** (Users, row menu and panel; `admin.users.action.reset_password`, permission `escrow.recover_member`):
    - If the person joined recovery escrow, the administrator enters the Escrow Key. Their Account Key is opened in that browser and a new Recovery Key is made; the old one stops working.
    - The person then uses "Forgot your password" with the new Recovery Key, chooses a new password, and keeps everything.
    - Otherwise the dialog explains that they must use their own Recovery Key, and how to turn escrow on for next time.
  - **"Reset and lose their data" is deliberately not offered.**
- **Sessions.**
  - `GET /admin/users/:id/sessions` lists device, address, signed-in time, last used, and whether it is active now.
  - `POST /admin/users/:id/sessions/:sessionId/revoke` ends one session; audited as `member.session_revoke`.
  - Both need `member.revoke_sessions`. The row menu offers "End a session…" next to "Sign out everywhere".
- **Dashboard.** People, Online now, Not joined yet and Suspended link to `/access/users?show=all|online|pending|suspended`.

## Consequences

- **Fewer confirmations** without weaker checks: a batch is still one permission check, one step-up and an audit event per rule.
- **Personal choices stay personal.** A person's font and density do not follow them to another browser.
- **Escrow decides recoverability.** Organizations that want administrators to help with forgotten passwords need recovery escrow on and people enrolled in it.
