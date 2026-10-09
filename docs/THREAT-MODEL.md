# Threat Model

Status: **Draft for review (Phase 0).**

## 1. Assets

Vault plaintext, master password, Account/Vault/Item keys, Recovery Key, session cookies, passkey credentials, TOTP seeds, audit log integrity, availability of the instance.

## 2. Attackers

| Actor | Capability |
|---|---|
| Remote anonymous | Reaches the public endpoints |
| Authenticated user | Valid account, tries to reach other users' data |
| Malicious member/admin | Elevated role inside an organization |
| Server operator / DB thief | Full access to DB, Redis, backups, logs |
| Network attacker | Observes or modifies traffic |
| Local malware / malicious extension | Runs on the user's device or browser |
| Supply-chain attacker | Compromises a dependency or build |

## 3. Threats and mitigations

| Threat | Mitigation | Residual risk |
|---|---|---|
| Database compromise | Client-side encryption; Argon2id; only ciphertext + minimal metadata stored; encrypted backups | Offline guessing of weak master passwords; clear metadata |
| Malicious server operator | Zero-knowledge storage; fingerprints for public keys | Operator can serve malicious JS (inherent to web delivery); documented |
| XSS | Strict CSP, Trusted Types, no `dangerouslySetInnerHTML`, output encoding, sanitized Markdown only | Browser bugs |
| CSRF | Token + Origin check + SameSite | Misconfigured proxy |
| SQL injection | Prisma parameterization, no raw SQL without review | Raw query mistakes |
| IDOR / privilege escalation | Central authorization on every request; IDs never trusted; per-resource tests | Logic bugs; covered by authz test suite |
| Session theft / fixation | HttpOnly Secure cookies, rotation, device binding signals, short lifetimes | Local malware |
| Credential stuffing / brute force / spraying | Rate limits per IP and per account, lockout with backoff, Argon2id, breach-safe messaging, passkeys | Distributed attacks |
| Replay | Nonce/challenge expiry, one-time use, AEAD with AAD | None known |
| Phishing | Passkeys (origin-bound), anti-phishing UX, no master password sent to server | User behavior |
| Malicious imports/attachments | Size/depth limits, schema validation, no HTML rendering, treat as untrusted, no server-side parsing of decrypted content | Parser bugs |
| Sharing abuse | Permissions + policy, expiry, audit, rate limit, step-up for external sharing | Recipient copies secrets |
| Recovery abuse | Recovery Key only, notifications, delay and audit on organization recovery | Lost Recovery Key means data loss |
| Escrow abuse (opt-in) | Per-member consent and withdrawal, key fingerprint to compare, step-up on critical permissions, audit and notification of every use, previous Recovery Key invalidated | A holder of the Escrow Key who is an administrator can take over enrolled accounts; no two-person control |
| Passkey-only sign-in (opt-in) | User verification required, PRF output never leaves the browser, origin-bound, single-use challenges, rate limits | Anyone who can unlock the authenticator can open the vault |
| Email interception | Generic messages, no secrets, invitation tokens single-use and short-lived, STARTTLS required in production | A mailbox owner can use an unused invitation link |
| Metadata leakage | Encrypt titles/URLs/names; minimal clear metadata | Counts, sizes, timestamps |
| Clipboard leakage | Auto-clear (best effort), user warning | Clipboard managers |
| Browser storage exposure | No secrets in localStorage; keys in memory only; encrypted offline cache if added | Local malware |
| Supply chain | Lockfiles, audit, Dependabot, SRI, no third-party runtime scripts, container scanning | Zero-day in a dependency |
| Insider (admin) | Admins cannot see private vaults; all admin actions audited; step-up | Trusted admin who also controls the server |
| SSRF | No server-side fetch of user URLs; if favicons are fetched, use an allowlist proxy with private-IP blocking | Optional feature |
| Audit tampering | Hash chain; restricted deletion; external anchor optional | Operator with key access |

## 4. Out of scope

Compromised endpoint with an unlocked vault, physical coercion, and an attacker who controls both the user's device and their Recovery Key.

## 5. Extension and desktop-agent risks (V2)

Local malware reading IPC or memory, impersonation of the local CLI or agent, URL-matching bypass for autofill (for example `evil-example.com`), and credential retrieval abuse. Required controls: per-integration scoped tokens, user presence for reveal, process/caller validation where the OS allows, no plaintext on disk, and full audit.

## 6. Review

Re-review at each phase boundary and before release. Findings are tracked in `SECURITY.md`.

## Item history and recycle bin

- **Deleted is not gone until purged.** A deleted item, and every earlier version of an item, stays in the database as ciphertext (history: `ITEM_HISTORY_MAX` versions; bin: `TRASH_RETENTION_DAYS`). Someone who obtains the vault key (a current member, or a removed member holding an old key and old ciphertext they downloaded earlier) can read it. Rotation protects data from the moment of removal, as before. Teams that need passwords gone at once should empty the bin or set a short retention.
- **History access is a separate permission** (`item.history_read`, not in the "Read only" share level) because old versions often hold old passwords.
- **Purge is permanent** and audited. The server cannot tell what is in the bin, only how many rows there are.

## Templates

- **Visible to the server:** which items share a template (the clear `templateId`), how many templates exist, and when they change. **Not visible:** template names and field names, which are encrypted, and any value.
- **Locking is server-enforced but only by counting.** The server cannot validate what a template contains, so a malicious or buggy client could write an item whose payload does not match its template. That affects only the user's own forms (extra or missing fields are ignored or shown empty), never the server's integrity.
- **Required fields and kinds are client-side checks.** They guide people; they do not protect data.

## Idle sessions and auto-lock

- **Two clocks.** The browser removes the vault keys after a quiet period (the part that protects a forgotten open tab, because the keys never leave the tab). The server ends sessions nobody used for an hour, which limits what a stolen cookie can do. Neither replaces the other: a locked tab still holds a valid session cookie, and a live session without keys cannot read anything.
- **The limit is advisory against a modified client.** The organization cap is enforced by the official web app; someone running a patched client can ignore it for their own keys. The server-side idle timeout cannot be skipped.
- **Session list.** It shows the user-agent and IP recorded at sign-in, which are self-reported by the browser; they help a person recognise a session and are not an identity check.

## One vault per person

- **Everyone owns exactly one vault, with its own random key.** Other people's data reaches you only through sharing (a whole vault, a folder or an item), each with its own key.
- **A vault cannot be deleted on its own**; it goes with its account. Items and folders have a recycle bin.
- **Names are encrypted.** The server sees how many items and folders exist, who can open which shared part and when they change, never their names.

## Roles

- **An administrator cannot read vault contents.** Roles cannot carry vault-content permissions and role assignment cannot create a key envelope, so even someone who can assign every role gains no access to a vault they were not shared.
- **Privilege ladders are closed.** A role editor cannot give what they lack, cannot give themselves roles, and cannot change built-in roles; every change needs a fresh password confirmation and is audited.
- **A compromised administrator account can still do harm within its permissions**, for example give someone the Auditor role to read the audit log, or remove people. Critical permissions (role changes, escrow, plaintext export, registration) stay with owners unless granted one by one, and the audit log records each change.
- **The menu can be wrong for up to a minute** after a role changes (it is refreshed every minute and on focus). The server decides every request, so a stale menu never grants access; it only shows a button that then fails, or hides one that would work.

## Two secrets

- **A stolen account password alone does not open the vault.** It signs in (with 2-step) but cannot unwrap the Account Key; the passphrase never reaches the server. With a stolen database, offline guessing targets the passphrase, so its strength matters most.
- **Step-up still uses the account password**, because only it can be checked by the server. Someone at an unlocked, signed-in browser who knows the account password could change the passphrase; they could already read everything there.

## Folder and item shares

- **Recipients hold only the key of what was shared.** Nested shared parts are reachable through their parent; nothing else in the vault can be decrypted with what they have, whatever the server does.
- **Revoking replaces the key** of the shared part. What the person already saw cannot be taken back.
- **A malicious server could still withhold or roll back ciphertext**, as for vaults; it cannot read it or redirect a share, because envelopes are sealed after a fingerprint check in the browser.
