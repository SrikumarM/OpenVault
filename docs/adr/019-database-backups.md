# ADR-019: Database backups — scheduled jobs, retention, age encryption, restore

**Status:** Accepted (phase 1: S3-compatible storage; phase 2: Google Drive and OneDrive)
**Date:** 2026-10-29
**Deciders:** Organization owner (product), maintainers (security, operations)

## Context

- **How backups worked before.** They were a paragraph in `BACKUP-RECOVERY.md` telling the operator to run `pg_dump -Fc` by hand. Nothing ran on a schedule, nothing left the host, nothing was encrypted, and no restore had ever been rehearsed. `DEPLOYMENT.md` listed this as unfinished.
- **One dump is a complete backup.** Everything the app keeps is in PostgreSQL: vaults, items, attachments, logo, icons and the audit chain. Redis holds only rate-limit counters.
- **What owners asked for.**
  - Several cron-scheduled jobs, each of which can be paused, resumed, created and deleted.
  - Retention policies that delete older files from remote storage, with the same controls.
  - Optional public-key encryption.
  - S3-compatible storage, Google Drive and OneDrive.
  - File names from a typed name plus a timestamp or a unique suffix.
  - All of it managed by administrators and by people given the permissions through a role.
- **The open question: restore on a new server.** "If I deploy a new server, won't the application overwrite the existing database?" A restore has to be safe on a new server and hard to trigger by accident on a server in use.

Tech debt this retires, scored as (impact + risk) × (6 − effort):

| Item | Type | Priority |
|---|---|---|
| No automated or off-site backup | Infrastructure | 24 |
| No rehearsed restore | Test / documentation | 28 |
| Restore needs the same `AUDIT_HMAC_KEY`, and nothing said so | Documentation | 30 |

## Decision

### What runs

- **The steps of a run.** The API dumps the database with `pg_dump --format=custom`, then:
  1. checks the dump with `pg_restore --list`;
  2. reads the dump's applied migrations, so a restore can tell its version;
  3. encrypts it when the job says so;
  4. uploads it, trying up to three times;
  5. records a `BackupRun` with the file's size, SHA-256 and the key fingerprints.
- **The client tools.** `postgresql16-client`, the same major version as the server, is in the image. The tools are started without a shell and connect through `PG*` variables, so no password appears on a command line.
- **The scheduler.** It is in-process. A 30-second tick takes the jobs and policies that are due.
  - **One instance per run.** Each run is claimed with a Redis lock (`SET NX PX`), so with several API instances one of them runs it, and runs of one job never overlap.
  - **Missed runs.** A job that was due while the server was down runs once when it is back.
  - **The schedule.** Cron, in the job's IANA time zone (`cron-parser`). Runs closer than 15 minutes apart are refused.
- **Failures.** A failure is recorded, audited, and notified to everyone holding `backup.manage`: in the app, and by email when SMTP is set. At most one notification per job every 6 hours.
- **Time limit.** `timeoutMinutes` stops `pg_dump` and the upload.

### File names

- **The pattern.** `<name>-<suffix>.dump[.age]`.
- **The name** is typed by a person. It is limited to `[A-Za-z0-9._-]`, at most 80 characters, and starts with a letter or digit, so it cannot leave the destination folder.
- **The suffix** is one of:
  - `YYYYMMDD-HHmmssZ` in UTC, so names sort by time;
  - 8 random base32 characters;
  - both.
- **One function for both sides.** The form's live preview and the server use the same `backupFileName` from `@pm/validation`.

### Encryption: age, written with Node's crypto

- **The format.** Files use the [age](https://age-encryption.org/v1) format with X25519 recipients.
  - **Readable without the app.** A file opens with the official tool even when this app is gone: `age -d -i key.txt file.dump.age`.
  - **Several recipients.** A file can be encrypted to several keys, for example an operator key and an offline break-glass key.
- **Our own implementation.** About 250 lines in `apps/api/src/backups/age.ts`, using `chacha20-poly1305`, X25519 and HKDF from `node:crypto`, and streaming in 64 KiB chunks.
  - **Why not the `age-encryption` package.** It is ESM-only and cannot load in the CommonJS API or its jest tests. Its streaming would also mean adapting web streams.
  - **Checked against the package.** The implementation was cross-checked against `age-encryption` 0.3.1 in both directions, at the chunk boundaries (0 B, 1 B, 64 KiB, 64 KiB + 1 B…), with a wrong key and with a changed file.
- **Two ways to add a key** (Backups → Encryption keys):
  1. **Generate.** `age-encryption` makes the key pair in the browser. The private key is shown once, with Download and Copy, and must be confirmed as stored. Only the public key is sent.
  2. **Paste** an `age1…` public key made with `age-keygen`. The private key then never touches a browser; this is the recommended choice for a strict setup.
- **The server stores public keys only.**
- **Retiring a key** stops new runs using it. Old runs keep the key fingerprints, so you can tell which private key opens which file. A job whose keys are all retired fails rather than upload in the clear, and the page warns about it.

### Destinations

- **One interface.** `BackupStorage` provides `put`, `get`, `delete` and `test`. Phase 1 ships S3-compatible storage through `@aws-sdk/client-s3` and `@aws-sdk/lib-storage`: AWS, MinIO, R2, Wasabi, B2 and OCI.
  - Checksums are sent only when the S3 API requires them, because several compatible services reject the SDK's newer defaults.
  - An upload is verified by comparing the remote size with the local size.
- **Credentials.**
  - They are sealed with AES-256-GCM under a key derived from `AUDIT_HMAC_KEY`, with `backup-destination:<id>` as additional data (`sealSecret`).
  - They are write-only: the API answers `hasSecrets` and never returns them. Editing without retyping them keeps them.
- **Saving a destination.** It is saved only after a test file has been written, read back and deleted.
- **Addresses.** In production, an endpoint must use https unless it is the server itself (localhost).
- **Google Drive and OneDrive (phase 2).** Both go through OAuth 2 with the organization's own app registration. A self-hosted server cannot ship a shared client.
  - **Scopes.** Google uses `drive.file`, so the app sees only files it created. Microsoft uses `Files.ReadWrite.AppFolder` with `offline_access`, which reaches only *Apps/<app name>*. Retention could not touch anything else even if it tried.
  - **Sign-in.**
    - *Connect* (`backup.manage`, step-up) stores a state for 10 minutes in Redis and answers the provider's sign-in address. The state is 32 random bytes and carries the destination, the person and a PKCE verifier.
    - The provider returns to `${WEB_ORIGIN}/api/v1/backups/oauth/callback`, through the web port. That route has no session guard, because the provider's redirect may arrive without the session cookie. The single-use state (`GETDEL`) authorizes it.
    - The code is exchanged with the verifier, the refresh token is sealed with the client secret, and the destination is tested.
  - **Created as `NEEDS_AUTH`.** A drive destination cannot be tested before sign-in, so it is saved as *Needs sign-in*.
  - **Tokens.** Each operation set gets a new access token from the refresh token. Microsoft sends a new refresh token on every refresh, and it replaces the stored one.
  - **When sign-in is refused.** `invalid_grant`, `invalid_client` or `unauthorized_client` sets the destination to `NEEDS_AUTH`. Its jobs then fail, which notifies the backup managers. A new client ID or secret also returns the destination to `NEEDS_AUTH`.
  - **Uploads.**
    - Google uses a resumable session; OneDrive uses an upload session.
    - Both send 10 MiB pieces, a multiple of both providers' piece units (256 KiB and 320 KiB).
    - After a failed piece, the session is asked how much arrived, and the upload goes on from there, up to four attempts.
    - The upload session URL carries its own authorization, so the access token is not sent to it.
  - **Checks.**
    - Google: the size and the MD5 must match.
    - OneDrive: the size, and the SHA-256 where OneDrive reports one (work accounts). Personal OneDrive reports only `quickXorHash`, which is not checked.
  - **Folders.** Google files go in a folder found by name, or made at the top of the Drive. Because of `drive.file`, a search can find only the app's own folders. OneDrive files go straight into the app folder. History records each file by its id, so renaming the Google folder does not break existing backups.

### Offline backup

- **What it is.** A backup made on request and downloaded in the browser (`POST /backups/offline`). It uses the same dump, check and age encryption as a job, but is never uploaded and gets no `BackupRun` row, so retention and History never see it.
- **Who may make one.** `backup.download` with step-up, the same as taking any backup file away. Only the person who made it can see its status or download it.
- **How long it is kept.** The state is in Redis for an hour and the file is in `/tmp/pm-offline-backups` for an hour. A restart deletes the folder. One is made at a time (the Redis lock `backup:lock:offline`).
- **Several API instances.** The file is on the instance that made it, so downloads must reach that instance.

### Retention

- **What it can delete.** A policy deletes only files recorded in `BackupRun` for its own job that succeeded and are not yet deleted. It never lists the bucket, so files the app did not make are never touched. Two jobs cannot share a file name at one destination, and a file another live run still records is kept.
- **Which files are kept.** A file is kept when any rule keeps it:
  - the last N;
  - those younger than N days;
  - the newest of each of the last N days, weeks or months (GFS, counted in UTC).

  The newest `minKeep` files (at least 1) always stay.
- **After a failure.** If the job's latest backup failed, nothing is deleted.
- **Preview.** The form shows which files would go today.
- **Recording.** Each deletion is recorded (`deletedAt`, `deletedBy = retention:<id>`) and audited as `backup.file.delete`. A file already missing from the storage is still marked deleted, and the result counts it as `missing`.

### Restore

The prerequisite in both cases is the same `AUDIT_HMAC_KEY`. It seals the two-step secrets and the destination credentials. `InstanceSettings.keyCheck`, an HMAC of a constant under that key, is recorded at start-up and travels in every dump.

**Checks before anything changes.** Restore reads the dump without touching any database, then refuses:

| Problem | Code |
|---|---|
| Encrypted, but no key given | `KEY_REQUIRED` |
| The key does not open it, or the file was changed | `KEY_INVALID` |
| Not a dump of this app | `NOT_A_BACKUP` |
| It has a migration this code does not know | `SCHEMA_NEWER` |
| It was made under another `AUDIT_HMAC_KEY` | `KEY_MISMATCH` |

**Replacing the database.** `BEGIN`, `DROP SCHEMA public CASCADE`, `CREATE SCHEMA public` and the restored dump go to `psql`; `COMMIT` is sent only after `pg_restore` exits cleanly, and a dump that breaks off kills `psql`, so the server rolls back. Either all of it happens or none of it does. Then:
1. `prisma migrate deploy` brings an older backup up to the code;
2. every session is ended;
3. a `backup.restore` event is written.

**A. A new server (empty database).** `/setup` offers *Restore from a backup* next to *New organization*.
- **Why it is safe.** There is nothing to overwrite.
- **The setup token.** It is required, as for setup.
- **The upload.** The file goes up in pieces of up to 5 MiB, so any size fits through the web port. Each piece names its offset, so a repeated piece is refused rather than doubled.
- **The private key.** It is used for this request only, and never stored or logged.
- **Retrying.** A refused restore keeps the upload for a day, so a wrong key can be corrected without sending the file again.
- **Only before setup.** The option is gone once setup is complete: a server in use is never overwritten from the browser.

**B. A server in use: command line only.** `node dist/backups/restore-cli.js --run <id> | --file <path> [--identity key.txt] [--destination <id> | --skip-safety-backup] --yes-overwrite-everything`. It:
- refuses while the API runs (it sees the scheduler's heartbeat in Redis), so stop the API first;
- downloads the file through the stored destination (`--run`) or takes a local one (`--file`);
- runs the same checks;
- makes a `PRE_RESTORE` safety backup of the current database to that destination (or `--destination`, required with `--file`) before replacing anything, then records that run again in the restored history. `--skip-safety-backup` leaves it out, for a database that is broken or already lost: then nothing can undo the restore.

**Downloading a file** takes `backup.download` (critical, step-up) and is audited.

### Permissions

| Permission | Risk | Allows |
|---|---|---|
| `backup.menu.view` | L | The Backups page (Administration → Backups, `/backups`) |
| `backup.read` | M | Seeing jobs, retention, destinations, keys and history |
| `backup.run` | H, step-up | Run now |
| `backup.manage` | C, step-up | Creating, changing, pausing, resuming and deleting jobs, policies, destinations and keys |
| `backup.download` | C, step-up | Downloading a backup file |

Who holds them by default:
- **Owners:** all five.
- **Admin:** menu, read and run. The critical ones stay with owners or a custom role, such as "Backup operators".
- **Auditor:** menu and read.
- **Member:** none.

## Options considered

### What to back up: logical dumps (chosen) or WAL archiving

| | `pg_dump` dumps | WAL archiving / PITR |
|---|---|---|
| Complexity | Low: one process, one file | High: base backups, an archive command, replay |
| Restore | One file, any time later, any host | Point in time, but needs the whole chain |
| Fits the request | Scheduled files, named, kept and deleted by policy | Continuous stream, not files to retain |

Dumps are chosen. Point-in-time recovery is deferred: the data changes slowly, and losing up to one interval is acceptable.

### Encryption: age (chosen), GPG, or our own format

- **GPG.** A large tool, and key handling that people get wrong. It does not stream from Node without a binary.
- **Our own format.** No other tool could open it, so a disaster would depend on this app.
- **age.** Small, modern, one format, and an official command-line tool. Chosen.

### Scheduler: in the API (chosen) or a sidecar container

A sidecar would need its own image, its own access to the database and the credentials, and a way to receive jobs from the UI. In the API it reuses the database, Redis, audit, notifications and the permission model. The Redis lock makes it safe with several instances.

### Google and Microsoft: plain REST (chosen) or their SDKs

`googleapis` is very large. Both APIs need only a few calls: resumable or chunked upload, download, delete, and token refresh. Plain `fetch` is chosen (`src/backups/oauth.ts`, `src/backups/drives.ts`).

## Consequences

- **Easier.**
  - A backup leaves the server on a schedule and is checked when it is made.
  - It is encrypted to keys the server does not hold.
  - It can be restored on a new server from the browser.
  - Every step is audited.
- **Harder.**
  - The API image carries the PostgreSQL client tools.
  - A run needs about twice the dump size in temporary space (`/tmp`).
  - A restore needs the same `AUDIT_HMAC_KEY` as the old server, so that key must be kept with the private backup key.
- **To revisit.**
  - OneDrive's `quickXorHash`, if a size check alone proves too weak for personal accounts.
  - Phase 3: an Overview tile saying how old the last backup is, and a weekly automated restore test into a scratch database.
  - Deferred: point-in-time recovery, and two-person approval for restore and download.

## Action items

1. [x] Model, migration `20261029090000_backups`, permissions, menu and audit events
2. [x] age encryption, S3 storage, runner, scheduler, retention, history and download
3. [x] Restore on the setup page (A) and from the command line (B), key check
4. [x] Web: Administration → Backups, and *Restore from a backup* on `/setup`
5. [x] Tests:
   - unit (`src/backups/backups.spec.ts`);
   - API (`test/backups.e2e-spec.ts`), with real `pg_dump`, an S3 store and the CLI.
6. [x] Phase 2: Google Drive and OneDrive destinations. Tested with faked HTTP (`src/backups/drives.spec.ts` and the connect case in `test/backups.e2e-spec.ts`); a real account is checked by hand.
7. [ ] Phase 3: last-backup tile and weekly restore test
