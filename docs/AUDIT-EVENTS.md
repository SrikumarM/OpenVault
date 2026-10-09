# Audit events

Every event is appended to a hash chain (`HMAC(prevHash, canonical(record))`). `GET /audit/verify`
recomputes it and reports the first broken sequence number. Details never contain secrets, keys,
passwords or item contents.

| Action | When | Detail |
|---|---|---|
| `setup.completed` | first owner created | |
| `auth.login` | login success or failure | `reason: "mfa"` when the second factor failed |
| `auth.logout` | sign out | |
| `auth.step_up` | password re-entered for a sensitive action | |
| `auth.password_change` | master password changed (all sessions revoked) | |
| `auth.recover` | recovery with the Recovery Key | |
| `auth.register.open` / `auth.register.invite` / `auth.register.activate` | account created through open registration, an invitation, or activation of an admin-created account | |
| `auth.mfa_enable` / `auth.mfa_disable` | two-step verification turned on or off | |
| `settings.registration.update` | allowed registration methods changed | new list |
| `member.create` / `member.invite` | admin-created account / invitation issued | |
| `vault.create` | vault created | |
| `vault.rename` | vault renamed (the name itself is encrypted and not logged) | |
| `vault.delete` | vault erased | `items`, `members` (counts) |
| `vault.rotate_key` | vault key replaced | `keyVersion` |
| `item.create` / `item.update` / `item.delete` | item written | |
| `folder.create` / `folder.update` / `folder.delete` | folder written; delete moves it to the recycle bin | `items`, `folders` (counts, on delete) |
| `template.create` / `template.update` / `template.delete` | template written | |
| `template.assign` | vault or folder template set or cleared | `templateId` |
| `session.revoke` | one of your sessions was ended | `current` |
| `session.revoke_all` | all other sessions were ended | `revoked` |
| `settings.security.update` | organization auto-lock limit changed | `maxIdleLockMinutes` |
| `auth.passphrase_change` | vault passphrase set or changed | |
| `item.version_delete` | one earlier version removed | |
| `scope.share` | a folder or item shared | `recipients` (count), `levels` |
| `scope.member_add` / `scope.member_update` / `scope.member_remove` | someone added, changed or removed | `target`, `level`, `expiresAt` |
| `scope.rotate` | a shared folder or item got a new key | `keyVersion` |
| `scope.unshare` | sharing stopped | `recipients` (count) |
| `role.create` / `role.update` / `role.delete` | custom role written | `permissions` (count) |
| `role.assign` | someone's roles replaced | `roles` (names) |
| `item.history_clear` | all earlier versions of an item removed | `removed` |
| `item.restore` / `folder.restore` | brought back from the recycle bin | `items`, `folders` (folders) |
| `item.purge` / `folder.purge` / `trash.empty` | erased from the recycle bin for good | counts |
| `trash.auto_purge` | retention period ended (no actor) | `items`, `folders` |
| `sharing.create` | vault shared | `target`, `permissions`, `expiresAt` |
| `sharing.revoke` | member removed | `target` |
| `sharing.pending` | share stored for a user without an account | |
| `transfer.export_encrypted` / `transfer.export_plaintext` / `transfer.import` | client-reported import or export | `count` |
| `audit.export` | audit log downloaded | |
| `audit.retention_update` / `audit.purge` | retention changed / old events removed | `days` / `removed` |
| `permission.assign` / `permission.revoke` | grant created or removed | `permission`, `effect`, `scopeType` |
| `auth.passkey_add` / `auth.passkey_remove` | passkey registered or removed | |
| `auth.login` with `detail.method = passkey` | passkey-only sign-in | |
| `escrow.enable` / `escrow.disable` | organization escrow turned on / off (disabling deletes all copies) | |
| `escrow.enroll` / `escrow.withdraw` | a member joined or left escrow | |
| `escrow.envelope_read` | an administrator downloaded a member's sealed copy | `resource` = member |
| `escrow.recovery_issue` | an administrator issued a new Recovery Key for a member | `resource` = member |
| `attachment.upload` / `attachment.download` / `attachment.delete` | encrypted file stored, read or removed | `size` on upload |

Reading the log needs `audit.read`, exporting it needs `audit.export`. Organization owners hold both.
Retention and signed webhook forwarding are described in [API.md](API.md#attachments-notifications-passkeys-retention).
