# Import and export

Status: implemented in the web client (Phase 9). The server never sees item plaintext, so both
directions run in the browser.

## Formats

| Format | Direction | Protection |
|---|---|---|
| Password-protected file (`*.pmx.json`) | export, import | Argon2id (same floors as the master password) plus AES-256-GCM, keyed by a separate export password. Format: `{ format: "pm-export", version: 1, kdfSalt, kdfParams, ct }`. Opens on any instance with the password alone. |
| CSV | import, export | None. Columns recognised on import: title/name, username, password, url, notes (also the headers used by Bitwarden, Chrome, KeePass and 1Password CSV exports). |

## Rules

- **Permissions.** Encrypted export needs `export.encrypted` on the vault, plaintext export needs
  `export.plaintext` (risk C) plus a password check in the last 5 minutes, import needs `item.create`.
  Vault owners hold all three on their own vaults.
- **Reporting.** Before any transfer the client calls `POST /vaults/:id/transfers`. The server checks
  the permission and writes `transfer.export_encrypted`, `transfer.export_plaintext` or
  `transfer.import` with the item count to the audit chain. This is client-reported: it records honest
  use and gates the UI, but it cannot stop someone who already holds decrypted data from copying it.
- **Limits.** Import: 20 MB, 5000 items per run. Items imported are created one by one as ordinary
  items, so conflicts, size limits and sync behave as usual.
- **CSV risks.** A plain CSV is readable by anything that can read the file, and spreadsheet programs
  may treat cells beginning with `=`, `+`, `-` or `@` as formulas. The UI says so and the export is only
  offered behind the password check. Audit CSV exports neutralise such cells; vault CSV exports do not,
  because they must round-trip passwords exactly.
- **Not included yet.** Attachments, folders and custom field types are not exported. Import creates
  login items only.
