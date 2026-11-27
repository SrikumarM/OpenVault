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
| Passkey-only sign-in (opt-in) | User verification required, PRF output never leaves the browser, origin-bound, single-use challenges, rate limits; the options answer takes no email and is the same for everyone (discoverable passkeys, one fixed PRF input), so it does not reveal who has an account | Anyone who can unlock the authenticator can open the vault; non-discoverable sign-in passkeys registered before that change work only as a second factor |
| Public-key substitution by the server or a DB writer | Fingerprints worked out in the browser; checked fingerprints pinned under the Account Key; keys checked against pins before every rotation after a removal, before any delete; own key derived from the private key; server refuses fingerprints that are not the key's hash | The first share with someone relies on an out-of-band check; the organization template library is still sealed to unchecked keys (accepted, see above) |
| Takeover of a pending account by a lower administrator | Temporary passwords and links shown to an administrator open an account only if that administrator could give all its roles and organization rules (scheduled ones included) at the time of use; shown invitation links give only roles both people could give | Any `member.invite` holder can activate a Member-only pending account; an emailed link to a mailbox the creator controls is not limited |
| First-run setup or browser restore claimed by a stranger | Setup token always required in every mode; when `SETUP_TOKEN` is unset the API prints a random one to its console at start-up | Whoever can read the server console or logs before setup is done |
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

## Several vaults per person

- **Each vault has its own random key**, sealed to each person who may open it. Sharing a vault, a folder or an item hands over only that key, so splitting data over vaults limits what any one share exposes.
- **Visible to the server:** how many vaults each person owns, how many items each holds, who can open which, and when they change. **Not visible:** vault names, colours and descriptions, which are encrypted.
- **Deleting a vault is final and for everyone.** Only its owner can, after confirming the account password, and never their last vault. Members are told; what they saw before stays seen.
- **Moving an item to another vault** re-wraps only its keys; the payload is unchanged. Everyone who could open the old vault loses the item, those of the new one gain it. A removed member who kept the old vault key and a copy of the ciphertext can still read that version, as with any revocation. Shared items and shared destination folders are refused, so a move never silently hands an item to someone.

## Template libraries

- **Templates live in vaults of their own**: a personal library (only you) and the organization's (everyone in the organization). They hold field layouts, never values.
- **The organization's key is sealed by an administrator's browser**, because the server cannot. It seals for newcomers using the fingerprint the server reports, without asking the administrator to compare it. A malicious server could therefore obtain that library's key, which reveals template names and field names only. Leaving the organization ends access at once; the key is replaced the next time an administrator signs in.
- **A vault keeps its own copy of each template its items use.** Changing or deleting a library template never changes existing items, and people who can open the vault can read its items' fields without the library. A copy can be older than the library template; that is by design.

## Roles

- **An administrator cannot read vault contents.** Roles cannot carry vault-content permissions and role assignment cannot create a key envelope, so even someone who can assign every role gains no access to a vault they were not shared.
- **Privilege ladders are closed.** A role editor cannot give what they lack, cannot give themselves roles, and cannot change built-in roles; every change needs a fresh password confirmation and is audited.
- **A compromised administrator account can still do harm within its permissions**, for example give someone the Auditor role to read the audit log, or remove people. Critical permissions (role changes, escrow, plaintext export, registration) stay with owners unless granted one by one, and the audit log records each change.
- **The menu can be wrong for up to a minute** after a role changes (it is refreshed every minute and on focus). The server decides every request, so a stale menu never grants access; it only shows a button that then fails, or hides one that would work.

## One password, two-step verification required, optional vault passphrase

- **Accounts start with one password.** It derives both the sign-in proof and, separately, the key that unwraps the Account Key; only the proof's slow hash reaches the server. With a stolen database, offline guessing targets this password, so its strength matters most.
- **Two-step verification is required by default** (`MFA_REQUIRED`). A stolen password alone does not start a session. Someone without a second factor must add one right after the password; until a code from the new authenticator is accepted there is no session, only a 15-minute ticket that can do nothing else. An attacker who knows the password of an account that has not enrolled yet could enrol their own authenticator first; invite people promptly, and treat an unexpected "two-step verification turned on" notification as an incident.
- **Lost phone:** the backup codes (shown once) sign in instead. There is no administrator reset of two-step verification yet.
- **A separate vault passphrase is optional** (Your account). With one, a stolen account password still cannot decrypt anything. Step-up keeps using the account password, the only secret the server can check.

## Folder and item shares

- **Recipients hold only the key of what was shared.** Nested shared parts are reachable through their parent; nothing else in the vault can be decrypted with what they have, whatever the server does.
- **Revoking replaces the key** of the shared part. What the person already saw cannot be taken back.
- **A malicious server could still withhold or roll back ciphertext**, as for vaults; it cannot read it or redirect a share, because envelopes are sealed after a fingerprint check in the browser.

## Temporary passwords for new users

Decision record: [ADR-008](adr/008-temporary-passwords.md).

- **What the administrator knows.** The temporary password, until the person's first sign-in. The server never sees it: the administrator's browser sends a login key under a fresh salt, and the server keeps a slow hash of that key.
- **What it protects.** Nothing encrypted. The account has no keys until its first sign-in, when the person's own browser creates them. Knowing the temporary password therefore never opened a vault.
- **Must change at next sign-in (on by default).** The person chooses a password of their own before any keys exist. The server refuses the temporary one again without seeing either password: the browser sends the new password's login key under the temporary salt, which must not match.
- **When the box is off.** Their keys are made from the password the administrator knows, so that administrator could later sign in as them and open their vault. The dialog says so. It is meant for shared or service accounts, and the choice is audited (`mustChange`).
- **Limits.**
  - It works for 7 days.
  - It is replaced by a new one or by an activation link.
  - It is gone after one use.
  - The account cannot be stolen by the temporary password after first sign-in.
  - Its login check shares the sign-in rate limits.
  - The answer reveals the account only after the right password, like a suspended account.
- **Showing it.** It is shown once, hidden until asked for. Copied sign-in instructions leave it out, so the two can travel by different channels. The `.csv` download contains it, as in cloud consoles; treat that file like the password.

## Roles when adding people, and why a session ended

Decision record: [ADR-009](adr/009-permissions-when-adding-people.md).

- **No new way to escalate.** Roles chosen in Add user need the same as Change roles: `role.assign`, a password confirmed in the last five minutes, and nothing the giver does not hold. They are checked before the account exists, so a refused request leaves nothing behind.
- **Stale invitations.** An invitation lives up to seven days. Its roles are given only as far as whoever chose them can still give them when it is accepted, so a demoted or departed administrator's invitation brings no roles.
- **End reasons reveal little, to the right person.** Only a request carrying that session's own cookie learns why it ended (an administrator, suspension, idle, a password change). A guessed or unknown token gets the bare `UNAUTHENTICATED`. Someone who stole a cookie learns that it no longer works, which they learn anyway.

## Password on demand, icons, sharing rules

Decision record: [ADR-010](adr/010-everyday-administration.md).

- **Password on demand.** The server still decides: a guarded action without a confirmation in the last five minutes is refused. The app only stops asking when the server would not; destructive actions always confirm. Step-up tries stay rate-limited.
- **Icon uploads.** Pictures are redrawn in the uploader's browser (dropping any script in an SVG), checked on the server (PNG signature, size, dimensions), served as `image/png` with `nosniff` and `default-src 'none'`, and only shown in `<img>`. Which vault or item uses an icon is encrypted with it.
- **Sharing rules.** The conditions are encrypted with a key only the creator has. The server sees who a rule is for and which items it shared (as it sees any share). The creator's browser pins each person's key fingerprint and refuses to share with a changed key until the creator checks it, so the server cannot slip in a key of its own. A rule shares nothing on its own: it acts only when its creator presses Sync.
- **Organization figures.** Counts and online state for people who may already see the people list. Nothing from inside a vault.

## Organization settings, allowed addresses and origins

Decision record: [ADR-011](adr/011-organization-settings-and-branding.md).

- **Public settings.** Name, logo, theme, font, density, formats, clipboard seconds and the minimum password length are readable without signing in (the sign-in page needs them). The allowed origins and addresses are not.
- **Minimum password length.** It is enforced in the browser only. The server never sees a password, so a modified client could choose a shorter one, as with the other password rules. The strength of the key derivation is still checked on the server.
- **Allowed addresses.** A request from outside the list is refused before anything else, sign-in included. Things to know:
  - The client address comes from the proxies the API trusts (`TRUST_PROXY_HOPS`). A wrong number either lets a forged `X-Forwarded-For` through (too many hops) or sees every request as the proxy (too few). The web container appends the address connecting to it, so it counts as one: `1` when clients reach the web port directly, `2` behind one HTTPS proxy. A client's own `X-Forwarded-For` then never decides the address. With a proxy in front, keep the web port unpublished so the proxy cannot be bypassed.
  - Saving a list without your own address is refused; `IP_ALLOWLIST_DISABLED=true` is the way back from a lock-out.
- **Allowed origins.** A listed origin gets CORS answers with credentials and passes the Origin check, so a page there can act for a signed-in person who visits it. That page still needs the CSRF token, which only the app receives at sign-in. List only sites you control.
- **Logo uploads.** Logos are redrawn in the browser and checked on the server like icons (PNG signature, size, dimensions), and served as `image/png` with `nosniff` and `default-src 'none'`.

## Sign-in protection

Decision record: [ADR-012](adr/012-sign-in-protection.md).

**Per address.** Attempts per minute, then a cooling period.

**Per account.** Wrong passwords within a window, from any address, lock the account for a cooling period.

**Lockout abuse.** Someone who knows an email can lock that person out. Locks are short by default, administrators can unlock, and an organization can turn account locks off (0).

**Shared addresses.** Many people behind one address share its limit.

## Database backups

Decision record: [ADR-019](adr/019-database-backups.md).

**A backup is the whole database.** Vault data in it stays end-to-end encrypted; account metadata, the audit log and
sealed secrets are not. Encrypt jobs to age keys the server does not hold, and keep the private keys offline.

**Stolen destination credentials.** They are sealed under `AUDIT_HMAC_KEY` with the destination id as additional data,
are never returned by the API, and should be limited to one bucket. A database dump alone does not open them.

**Google Drive and OneDrive sign-in.**
- **What is stored.** The refresh token is sealed with the client secret, as above.
- **What it can reach.** The scopes reach only the files the app created (`drive.file`) or its app folder
  (`Files.ReadWrite.AppFolder`), never the rest of the account.
- **The callback.** It has no session. A single-use, 10-minute, 256-bit state authorizes it, and only someone holding
  `backup.manage` with step-up can make one. The state also carries a PKCE verifier, so an intercepted code cannot be
  redeemed without it.
- **Redirects.** The callback only ever redirects to `WEB_ORIGIN`.
- **A stolen refresh token.** Without the client secret it is useless. It ends when the account owner removes the
  app's access.

**A deleted or poisoned backup.** Retention deletes only files recorded for its job, never by listing the bucket, and
keeps at least `minKeep`. It stops after a failed backup. Object-lock or versioning on the bucket protects against an
attacker holding the storage credentials.

**Overwriting a server in use.** The browser can restore only while setup is not complete. A server in use is restored
from the command line, which makes a safety backup first. Every restore is checked before anything is replaced (the key
opens the file, it is this app's dump, not newer than the code, same `AUDIT_HMAC_KEY`), and the replacement is one
transaction.

**The private key at a setup restore.** It is sent once, over the web port, to a server that has no data yet. It is
used in memory for that request and never stored or logged. Prefer pasting it on the new server's own network.

**Who may act.** Changing jobs and downloading files are critical and need step-up; everything is audited, including
scheduled runs and each file retention deletes.
