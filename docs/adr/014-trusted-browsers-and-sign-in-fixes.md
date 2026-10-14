# ADR-014: Trusted browsers, a code after a passkey, and the passphrase stays in charge

**Status:** Accepted (the passkey rule in "The passphrase opens the vault" is superseded by ADR-015)
**Date:** 2026-10-14
**Deciders:** Organization owner (product), maintainers (security)

## Context

- **Bug:** with a separate vault passphrase, signing in with a passkey opened the vault without asking for the passphrase. The passkey's PRF envelope unlocked the Account Key directly, and "Unlock with a passkey" on the lock screen did the same.
- **Request: a code after a passkey.** Passkey sign-in should also ask for the authenticator code.
- **Request: typed passwords.** Sign-in passwords must be typed, not pasted.
- **Request: trust a browser.** After a correct password and code, people may trust their browser for an organization-set number of days, then sign in there without the code.
- **Request: a plainer sign-in page.** Remove the sample vault cards and licence line.

## Decision

- **The passphrase opens the vault.** If an account has a separate vault passphrase, a passkey sign-in ends at "Vault locked" and the passphrase opens the vault. Passkey unlock is not offered for such accounts. Accounts without a separate passphrase keep one-step passkey sign-in.
- **A code after a passkey.**
  - Someone with an authenticator app who signs in with a passkey gets `401 MFA_REQUIRED` with a five-minute ticket (in Redis, hashed), unless the browser is trusted.
  - `POST /auth/passkeys/login/mfa { ticket, totp }` checks the code (rate-limited like other codes) and starts the session. The passkey's PRF output stays in the browser's memory in between.
- **Trusted browsers.**
  - **Setting:** Settings → Security, "Trust a browser for" N days (default 30; 0 = never offered).
  - **The offer:** after a sign-in with a second factor, the reply carries `trustOffer: { days }`. The app then asks "Trust this browser?", with Yes (for N days) or No (always ask for the code).
  - **Yes:** `POST /auth/trust-browser` (only within 10 minutes of that sign-in) stores a random token, kept server-side only as a hash, in an httpOnly `pm_trust` cookie for N days.
  - **On that browser:** signing in asks for the password but not the code. Every other browser still needs the code.
  - **Dropped by:**
    - a password change;
    - turning two-step off, or an administrator resetting it;
    - "Sign out everywhere";
    - suspension;
    - "Forget trusted browsers" in Your account (`POST /auth/trusted-browsers/forget`).
  - **Audit:** `auth.browser_trusted`, `auth.browsers_forgotten`, and `auth.login` with `trustedBrowser`.
- **No pasting** into the sign-in and unlock password field (paste and drop are blocked, with a note). This was the organization's choice. NIST SP 800-63B advises against it, because it discourages long passwords from a password manager. The recovery and password-change forms still allow paste.
- **Sign-in page:** only the promise and the three points; no sample vaults, no licence line.

## Consequences

- A trusted browser still needs the password. Someone with the device and the password can sign in without the code there, which is the choice people make when they press Yes. Public or shared computers should not be trusted, and the prompt says so.
- People with a separate passphrase type it after every passkey sign-in. That is the reason to have one.
