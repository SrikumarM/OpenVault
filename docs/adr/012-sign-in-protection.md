# ADR-012: Sign-in protection with cooling periods

**Status:** Accepted
**Date:** 2026-10-13
**Deciders:** Organization owner (product), maintainers (security)

## Context

ADR-011 made "sign-in attempts per minute" a setting. The owner asked for a proper scheme, with a cooling period: "5 attempts a minute, then wait 10 minutes".

**What existed before:**
- **Per address:** a fixed-window counter (30 a minute) that started again at the next minute.
- **Per account:** a hidden counter (8 attempts in 5 minutes, right or wrong).
- Neither could be changed, and neither had a cooling period: a scanner just waited for the next window.

## Decision

Two layers, both settings in **Settings → Security** (permission `security.manage`, password asked again):

| Layer | Settings (default) | What it does |
|---|---|---|
| Per address | **Sign-in attempts per minute** (30), **Cooling period for an address** (5 minutes; 0 = next minute) | Every sign-in step from one IP address counts, right or wrong. Going over blocks that address for the cooling period, so a new minute does not reset it. |
| Per account | **Wrong passwords before an account is locked** (8; 0 = never), **Counted within** (15 minutes), **Lock the account for** (15 minutes) | Wrong passwords for one account, from any address, within the window, lock the account for the cooling period. Even the right password is refused until it ends. A successful sign-in starts the count again. |

- **Covered steps:** the password sign-in, the passkey sign-in, two-step enrolment and the first sign-in all use the address layer. The password checks (password sign-in, passkey options) also use the account layer.
- **Refusals:** `429` with `RATE_LIMITED` (address) or `ACCOUNT_LOCKED` (account), `details.retryAfter` in seconds, and a message saying when to try again ("Try again in 10 minutes").
- **Audit:** `auth.address_blocked` and `auth.account_locked`, once per block or lock.
- **Administrators:**
  - Users shows "Sign-in locked, N min left" on a locked person.
  - **Unlock sign-in** (`admin.users.action.unlock_sign_in`, permission `member.revoke_sessions`) ends a lock and clears the count; audited as `member.sign_in_unlock`.
- **Storage:** Redis keys under `rl:login:*` with their own expiry. The account is identified by a keyed hash of the email, so Redis holds no addresses of people.

## Options considered

- **Only a longer fixed window.** Rejected: it still resets all at once.
- **Exponential back-off per account.** Clearer to explain as a fixed lock with a count; it may come later.
- **CAPTCHA after failures.** Rejected: third-party scripts are not allowed by the page's security policy, and it does not stop credential-stuffing tools.

## Consequences

- **Lockouts can be abused.** Someone who knows an email can lock that account out with wrong passwords. Mitigations:
  - the lock is short by default;
  - the address layer slows such an attack;
  - an administrator can unlock;
  - setting the count to 0 turns account locks off.
- **Shared addresses.** Behind a shared address (an office, a VPN), many people share the address limit; raise it there.
