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
