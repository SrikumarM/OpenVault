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
| `auth.register.open` / `auth.register.invite` / `auth.register.activate` | account created through open registration, an invitation, or activation of an admin-created account (by link or at the first sign-in with a temporary password) | `via: "temporary_password"`, `ownPassword`; `roles` given with an invitation |
| `account.key_pins_update` | someone saved the key fingerprints they checked (encrypted; the server cannot read them) | |
| `auth.mfa_enable` / `auth.mfa_disable` | two-step verification turned on or off | `at: "sign-in"` when set up during sign-in (required by policy); failures are logged too |
| `settings.registration.update` | allowed registration methods changed | new list |
| `member.create` / `member.invite` | admin-created account / invitation issued | `method: "temporary_password"`, `mustChange`, `roles` chosen in Add user |
| `member.temporary_password` | an administrator set a new temporary password for someone who has not signed in yet | `mustChange` |
| `member.mfa_reset` / `member.passkeys_reset` | an administrator reset someone's two-step verification or removed their passkeys | `removed` (passkeys) |
| `member.sessions_revoke` | an administrator signed someone out everywhere | `revoked` |
| `member.suspend` / `member.reactivate` | someone was suspended or reactivated | |
| `member.remove` | someone was removed with the vaults they owned | `email`, `vaults` |
| `member.activation_renew` / `member.invite_renew` / `member.invite_cancel` | a new activation or invitation link, or an invitation cancelled | |
| `vault.create` | vault created | |
| `vault.rename` | vault renamed (the name itself is encrypted and not logged) | |
| `vault.delete` | vault erased by its owner | `items`, `folders` (counts) |
| `library.create` | a template library was created | `library` (`personal` or `organization`) |
| `item.relocate` | item moved to another vault | `from`, `to`, `versions`, `attachments` |
| `vault.rotate_key` | vault key replaced | `keyVersion` |
| `item.create` / `item.update` / `item.delete` | item written | |
| `folder.create` / `folder.update` / `folder.delete` | folder written; delete moves it to the recycle bin | `items`, `folders` (counts, on delete) |
| `template.create` / `template.update` / `template.delete` | template written | |
| `template.assign` | default template of a vault or folder set or cleared | `templateId` |
| `session.revoke` | one of your sessions was ended | `current` |
| `session.revoke_all` | all other sessions were ended | `revoked` |
| `settings.security.update` | organization auto-lock limit changed | `maxIdleLockMinutes` |
| `auth.passphrase_change` | vault passphrase set or changed | |
| `item.version_delete` | one earlier version removed | |
| `scope.share` | a folder or item shared | `recipients` (count), `levels` |
| `scope.member_add` / `scope.member_update` / `scope.member_remove` | someone added, changed or removed | `target`, `level`, `expiresAt` |
| `scope.rotate` | a shared folder or item got a new key | `keyVersion` |
| `scope.unshare` | sharing stopped | `recipients` (count) |
| `role.create` / `role.update` / `role.delete` | custom role written, or the Member role's self-service permissions switched | `permissions` (count), or `added` and `removed` for the Member role |
| `role.assign` | someone's roles replaced, or given while adding them | `roles` (names); `via: "create"` or `"invitation"` when given with Add user (for an invitation the actor is whoever chose the roles) |
| `item.history_clear` | all earlier versions of an item removed | `removed` |
| `item.restore` / `folder.restore` | brought back from the recycle bin | `items`, `folders` (folders); `folders` on an item restored with its folders; `with: "item"\|"folder"` on a folder brought back for something inside it |
| `item.purge` / `folder.purge` / `trash.empty` | erased from the recycle bin for good | counts |
| `trash.auto_purge` | retention period ended (no actor) | `items`, `folders` |
| `sharing.create` | vault shared | `target`, `permissions`, `expiresAt` |
| `sharing.revoke` | member removed | `target` |
| `sharing.pending` | share stored for a user without an account | |
| `transfer.export_encrypted` / `transfer.export_plaintext` / `transfer.import` | client-reported import or export | `count` |
| `audit.export` | audit log downloaded | `filters`, `count` |
| `icon.create` / `icon.rename` / `icon.delete` | the organization's icon library changed | `name`, `size` |
| `share_rule.create` / `share_rule.update` / `share_rule.delete` | a sharing rule saved or removed (resource: its vault) | `rule`, `recipients`, `items` |
| `share_rule.sync` | a sharing rule synced (each share is also its own `scope.*` event) | `rule`, `added`, `removed` |
| `template.export` / `template.import` | templates written to or read from a file | `library`, `count` |
| `settings.update` / `settings.reset` | an organization setting changed or set back to its default (resource `setting:<key>`) | `key`, `from`, `to` (and `size` for an uploaded logo) |
| `auth.address_blocked` | an address went over the sign-in attempts per minute and waits for the cooling period | `perMinute`, `minutes` |
| `auth.account_locked` | too many wrong passwords locked an account (resource: the person, when the account exists) | `attempts`, `minutes` |
| `member.session_revoke` | an administrator ended one of someone's sessions | `session` |
| `member.sign_in_unlock` | an administrator ended a sign-in lock | `wasLocked` |
| `security.ip_denied` | a request from an address outside the allowed list was refused (at most once a minute per address) | `path` |
| `audit.retention_update` / `audit.purge` | retention changed / old events removed | `days` / `removed` |
| `permission.assign` / `permission.revoke` | grant created or removed | `permission`, `effect`, `scopeType` |
| `auth.passkey_add` / `auth.passkey_remove` | passkey registered or removed | |
| `auth.login` with `detail.method = passkey` | passkey-only sign-in | |
| `escrow.enable` / `escrow.disable` | organization escrow turned on / off (disabling deletes all copies) | |
| `escrow.enroll` / `escrow.withdraw` | a member joined or left escrow | |
| `escrow.envelope_read` | an administrator downloaded a member's sealed copy | `resource` = member |
| `escrow.recovery_issue` | an administrator issued a new Recovery Key for a member | `resource` = member |
| `attachment.upload` / `attachment.download` / `attachment.delete` | encrypted file stored, read or removed | `size` on upload |
| `backup.destination.create` / `.update` / `.delete` / `.test` | backup destination added, changed, deleted or tested (credentials never logged) | `name`, `kind`, `bucket`; `secretsChanged`; `ok`, `error` |
| `backup.offline.create` / `.download` | someone made an offline backup, or downloaded it to their computer | `encrypted`, `keyFingerprints`; `fileName`, `size`, `sha256` |
| `backup.destination.connect` | someone came back from signing in to Google Drive or OneDrive; `failure` when access was refused or the test failed (tokens never logged) | `name`, `kind`, `error` |
| `backup.key.create` / `backup.key.retire` / `backup.key.delete` | age public key added, retired or deleted | `name`, `fingerprint` |
| `backup.job.create` / `.update` / `.pause` / `.resume` / `.delete` / `.run` | backup job changed, or started with Run now | `name`, `cron`, `timeZone`, `changed` |
| `backup.run.success` / `backup.run.failure` | a backup finished or failed (scheduled runs have no actor) | `jobId`, `trigger`, `fileName`, `size`, `encrypted`; `error` |
| `backup.retention.create` / `.update` / `.pause` / `.resume` / `.delete` / `.run` | retention policy changed or applied | `deleted`, `kept`, `missing`, `errors`, `skipped` on run |
| `backup.file.delete` | retention deleted one backup file | `fileName`, `policyId`, `alreadyGone` |
| `backup.file.download` | someone downloaded a backup file | `fileName` |
| `backup.restore` | the database was replaced from a backup (written into the restored chain) | `users`, `vaults`, `schemaVersion` |

Reading the log needs `audit.read`, exporting it needs `audit.export`. Organization owners hold both.
Retention and signed webhook forwarding are described in [API.md](API.md#attachments-notifications-passkeys-retention).
