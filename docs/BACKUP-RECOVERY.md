# Backup and recovery

## What to back up

| Item | Why | How |
|---|---|---|
| PostgreSQL database | All vaults, items, envelopes, audit chain. Everything is ciphertext, but it is the only copy. | `pg_dump -Fc` on a schedule, copied off the host, encrypted at rest. |
| `AUDIT_HMAC_KEY` | Without it the audit chain cannot be verified, and prelogin fake salts change. | Store with your other deployment secrets, separate from the database dump. |
| `deploy/.env` | Database and Redis passwords, setup token. | Secret manager or offline copy. |
| Redis | Sessions and rate-limit counters only. | Not needed; users simply sign in again. |

Backups of the database do **not** contain anything that unlocks it: the server never holds master
passwords, Account Keys or vault keys.

## Restore

1. Start the db stack with empty volumes and the same `.env`.
2. `pg_restore --clean --if-exists -d pm backup.dump`.
3. Start the app stack. It runs `prisma migrate deploy`, which is a no-op when the schema is current.
4. Sign in and spot-check a vault. Run the audit chain verification (`AuditService.verify`) if audit
   integrity matters to you.

Rehearse a restore on a scratch host before you need it.

## When a user is locked out

- Forgot the master password but has the **Recovery Key**: use `/auth/recover`. It proves possession
  of the key, unwraps the Account Key in the browser, and sets a new password. Data is unchanged.
- Lost both: the data cannot be recovered. This is the cost of zero-knowledge, **unless** the organization turned on
  recovery escrow and the member opted in (next section).

## Organization recovery escrow (optional, off by default)

Escrow exists for organizations that accept a trade: an administrator can help a member who lost both their master
password and Recovery Key, in return for trusting that administrator. **It deliberately weakens zero-knowledge for
the members who join.** If you do not want that, never turn it on; nothing else depends on it.

How it works:

1. An administrator with `escrow.manage` (critical, step-up) enables escrow. Their browser creates an **Escrow Key**
   (an ECDH key pair). The server stores only the public half and its fingerprint. The private half is shown once and
   must be kept offline by the organization (print it, or keep it on an encrypted drive). The server never sees it.
2. Every member is notified. Nobody is enrolled automatically. A member who agrees clicks *Enrol me in escrow* in
   Settings; their browser seals a copy of their Account Key to the Escrow Key and uploads it. They can withdraw at any
   time, which deletes the copy. Members should compare the key fingerprint with the one the administrator gives them
   out of band, because the server could otherwise substitute its own key.
3. To help a member, an administrator with `escrow.recover_member` (critical, step-up) downloads that member's sealed
   copy, opens it in their browser with the Escrow Key, and wraps the Account Key under a **fresh Recovery Key**. The
   server replaces the member's recovery envelope. The administrator gives the new Recovery Key to the member, who uses
   the normal recovery page and chooses their own new master password. The administrator never sets or learns it.
4. Every read of a copy and every issued key is audited (`escrow.envelope_read`, `escrow.recovery_issue`) and the
   member gets a notification (and an email, if SMTP is on). The member's previous Recovery Key stops working.
5. Disabling escrow deletes every enrolled copy.

What this does and does not protect against:

- A holder of the Escrow Key who is also an administrator could open an enrolled member's Account Key, and so read that
  member's vaults, or issue themselves a Recovery Key and take over the account. Audit and notification make this visible
  afterwards; they do not prevent it. Single-administrator recovery is what is built; there is **no two-person approval**.
- The database alone is still useless without the Escrow Key. The server alone cannot recover anyone.
- Anyone who loses the Escrow Key loses the escrow. Disable and re-enable to create a new one; members enrol again.
- Only the Account Key is escrowed, and only for members who chose to. It does not change how vault keys are shared.

## Rotating secrets

- Database or Redis password: change in `deploy/.env`, restart the db stack, then the app stack.
- `SETUP_TOKEN`: only needed for first run; remove it from the environment afterwards if you prefer
  (production requires it to be set, so replace it with a new random value instead of deleting).
- `AUDIT_HMAC_KEY`: do not rotate without keeping the old key for verifying older events.
