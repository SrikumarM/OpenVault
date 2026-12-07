# Backup and recovery

## What to back up

| Item | Why | How |
|---|---|---|
| PostgreSQL database | All vaults, items, attachments, envelopes, logo, icons and the audit chain. Everything is ciphertext, but it is the only copy. | **Administration → Backups** (below): scheduled, checked, encrypted and copied off the host. |
| `AUDIT_HMAC_KEY` | It seals two-step secrets and backup destination credentials, and keys the audit chain. A restore is refused under a different key. | Keep it with your private backup key, **apart from the backups**. |
| Private backup keys (`AGE-SECRET-KEY-1…`) | Only they open encrypted backups. The server never has them. | Offline: a password manager entry, a printed copy, an encrypted drive. |
| `deploy/.env` | Database and Redis passwords, setup token. | Secret manager or offline copy. |
| Redis | Rate-limit counters only. | Not needed. |

A backup does **not** contain anything that unlocks a vault: the server never holds master passwords, Account Keys or
vault keys. People sign in after a restore with their usual password.

## Scheduled backups (ADR-019)

Everything is under **Administration → Backups**. To see the page you need `backup.menu.view` and `backup.read`.
Changing anything needs `backup.manage`, running a backup now needs `backup.run`, and downloading a file needs
`backup.download`. Owners hold all five. Admins can see backups and run them. To let someone manage backups, give them
a role such as "Backup operators".

### 1. Add a destination

A destination is S3-compatible storage, a Google Drive or a OneDrive.

#### S3-compatible storage

Any S3-compatible storage works: Amazon S3, MinIO, Cloudflare R2, Wasabi, Backblaze B2 or Oracle Cloud.

1. Create a bucket.
2. Create credentials that may only read, write, list and delete in that bucket. For AWS, an IAM policy on
   `arn:aws:s3:::BUCKET` and `arn:aws:s3:::BUCKET/*` with `s3:PutObject`, `s3:GetObject`, `s3:DeleteObject` and
   `s3:ListBucket`.
3. In **Destinations**, choose **New destination**. Give it the endpoint (leave it empty for AWS), region, bucket, a
   folder, and the access and secret keys. MinIO and some other services need **Path-style addresses**.

Saving writes a test file, reads it back and deletes it. Nothing is saved until that works. The credentials are stored
encrypted under `AUDIT_HMAC_KEY` and are never shown again. In production the endpoint must use https.
Once a destination holds backups, its bucket and endpoint cannot change: History records each file by its name in
that bucket. For another bucket, add a new destination.

#### Google Drive

The app signs in to one Google account and can reach only the files it creates there (scope `drive.file`). A
self-hosted server cannot share one Google app, so register your own once:

1. In the [Google Cloud console](https://console.cloud.google.com), create a project and enable the **Google Drive API**.
2. Under **OAuth consent screen**, choose *Internal* for a Google Workspace organization, or *External*. For *External*,
   set the publishing status to **In production**. Google ends a *Testing* app's sign-in after 7 days, and backups
   then stop.
3. Under **Credentials → Create credentials → OAuth client ID**, choose **Web application**. Under **Authorized
   redirect URIs**, add `https://<your server>[BASE_PATH]/api/v1/backups/oauth/callback`. The destination form shows the exact
   address.
4. In **Destinations → New destination**, choose **Google Drive**. Enter a folder name, the client ID and the client
   secret, then choose **Save and sign in**.
5. Sign in with the account the backups should go to, and allow access. You come back to **Destinations**, where the
   destination shows *Working* after a test file is written, read back and deleted.

The folder is made at the top of the Drive the first time it is needed. If someone deletes it, the next backup makes
it again.

#### OneDrive

The app signs in to one Microsoft account and writes only to its own app folder, *Apps/<app name>* (permission
`Files.ReadWrite.AppFolder`). Register your own app once:

1. In the [Microsoft Entra admin center](https://entra.microsoft.com), open **App registrations → New registration**.
   Choose which accounts may sign in: personal accounts, your organization's, or both.
2. Under **Redirect URI**, choose the **Web** platform and enter `https://<your server>[BASE_PATH]/api/v1/backups/oauth/callback`.
3. Under **Certificates & secrets**, make a client secret and copy its value. A client secret expires, after at most
   24 months. Make a new one before then and enter it on the destination.
4. Under **API permissions**, add the Microsoft Graph delegated permissions `Files.ReadWrite.AppFolder` and
   `offline_access`.
5. In **Destinations → New destination**, choose **OneDrive**. Enter the application (client) ID and the secret.
   - Leave **Directory** as `common` to let any account the registration allows sign in.
   - To allow only one organization's accounts, enter that organization's directory ID or domain.
6. Choose **Save and sign in**, then sign in and allow access.

#### Needs sign-in

The server keeps a refresh token for each Google Drive or OneDrive destination, encrypted under `AUDIT_HMAC_KEY`. The
token stops working when:
- someone removes the app's access in the account;
- the client secret expires or is changed;
- the account's password is reset (Microsoft).

The destination then shows **Needs sign-in**, and its jobs fail and notify the backup managers. Choose **Sign in** on
the destination to connect it again. Entering a new client ID or secret also needs a new sign-in.

### Offline backup

**Backups → Offline backup** makes a full backup now and your browser saves it to your computer. It is not a job and
goes to no destination. It needs the `backup.download` permission and your password.

1. Choose whether to encrypt it, and to which keys. Encrypting is recommended: a file on a laptop is easy to lose.
2. Choose **Back up and download**. The download starts as soon as the backup is ready.
3. Compare the SHA-256 shown with the file's: `sha256sum offline-backup-*.dump.age`.

The file restores like any other backup, on the setup page of a new server or with `restore-cli.js --file`. The
server keeps it for an hour, so **Download again** works in that time. Offline backups are not in History; the audit
log records who made and downloaded each one. Only one can be made at a time.

### 2. Add an encryption key (recommended)

Backups are encrypted with [age](https://age-encryption.org). A file can be opened only with the private key of one of
the public keys it was encrypted to.

- **Strict, and recommended.** On a trusted machine run `age-keygen -o backup-key.txt`. Paste the `age1…` public key
  it prints in **Encryption keys → Add public key**, then store `backup-key.txt` offline.
- **Convenient.** **Encryption keys → Generate** makes the key pair in your browser. Download or copy the private key
  when it is shown: it is shown once. Only the public key is sent to the server.

Encrypt to two keys (for example yours and an offline break-glass key) so that losing one does not lose the backups.
Retiring a key stops new backups using it. Files already made with it still need its private key; History shows each
file's key fingerprints.

### 3. Create a job

In **Jobs → New job**, give it:
- a name;
- a schedule (every hour, day, week or month, or custom cron, at most every 15 minutes) and its time zone;
- a destination;
- a file name and what is added to it (date and time in UTC, 8 random characters, or both). Each job at a
  destination needs its own file name, so one job's retention never deletes another job's files;
- **Encrypt this backup**, with its keys.

The form previews the name, for example `pm-prod-20261029-020000Z-k3f9q2xa.dump.age`.

Each run:
1. dumps the whole database (`pg_dump --format=custom`);
2. checks the dump (`pg_restore --list`);
3. encrypts it;
4. uploads it, trying up to three times;
5. records size, SHA-256 and status in **History**.

A failed run notifies everyone who manages backups, in the app and by email when SMTP is set, at most once every
6 hours per job. **Pause** stops a job without deleting it. **Run now** starts it at once.

A run needs about twice the size of a dump in free space under `/tmp` in the API container. A job is stopped after
its time limit (60 minutes by default).

### 4. Add retention

In **Retention → New policy**, choose a job and any of these rules:
- keep the last N;
- keep everything younger than N days;
- keep one a day, a week or a month for N periods.

A file stays when **any** rule keeps it, and the newest *Always keep at least* files are never deleted. **Preview**
lists what would be deleted today.

A policy deletes only files its own job made, as recorded in History. It never lists the bucket, so other files in the
folder are safe. If the job's latest backup failed, the policy deletes nothing until a backup succeeds again.

## Restore

**How restore works.** The database is replaced as a whole. Everything else follows from that.

- **A new server** starts with an empty database. Restoring there overwrites nothing, so it is done in the browser,
  on the setup page.
- **A server in use** would lose everything since the backup. Restoring there is a command-line operation, and it
  makes a safety backup first.

**Before you start, in both cases.** The server must use the **same `AUDIT_HMAC_KEY`** as the one the backup came
from. Otherwise the restore is refused (`KEY_MISMATCH`): nobody could pass two-step sign-in, and no destination could
be opened.

**What is checked first.** Nothing is changed until all of these pass:
- the private key opens the file;
- it is a backup of this app;
- it is not from a newer version of the app (`SCHEMA_NEWER`: update the server first);
- the key check matches.

**What happens next.**
1. The old schema is dropped and the backup is loaded in **one transaction**. It is committed only when the whole
   file loaded. If loading fails, the database stays as it was.
2. Newer migrations are applied. If that fails (`UPGRADE_FAILED`), the backup is in place but not upgraded: fix the
   cause and run `prisma migrate deploy`, or restore again.
3. Everyone is signed out. The backup that was running when the dump was made shows as interrupted.

### A. A new server

1. Deploy as usual, with the old `AUDIT_HMAC_KEY` and a `SETUP_TOKEN` in `deploy/.env`.
2. Get the backup file: **History → Download** on the old server (`backup.download`, password required), or straight
   from your storage.
3. Open the new server. On **Set up** choose **Restore from a backup**, then give:
   - the file;
   - the private key (paste it, or choose the key file), when the file is encrypted;
   - the setup token.

   The file uploads in pieces, so any size works through the web port.
4. Everyone signs in with their usual password. Passkeys, vaults and roles are as they were when the backup was made.

The option disappears once setup is complete, so a server in use can never be overwritten from the browser.

### B. A server in use

The command runs inside the API image, with the API stopped:

```sh
cd deploy
docker compose stop api
docker compose run --rm api node dist/backups/restore-cli.js --run <runId> --yes-overwrite-everything
#   or a local file:   --file /path/in/container/backup.dump.age --identity /path/key.txt --destination <destinationId>
docker compose start api
```

- `--run` downloads the file through its destination and checks it against the SHA-256 recorded when it was made.
  Copy the run id from History.
- `--file` takes a file inside the container. Mount it with `-v`.
- `--identity` is the private key file, for an encrypted backup.
- **Safety backup.** Before replacing anything the command makes a `PRE_RESTORE` backup of the current database to
  the backup's destination (or `--destination`). It prints the file name and keeps the run in History, so you can
  restore it if needed. `--skip-safety-backup` skips it.
- **It refuses while the API is running.** Wait about 90 seconds after stopping it.

### Without the app

Encrypted backups open with the official `age` tool. Any PostgreSQL 16 restore works on the result:

```sh
age -d -i backup-key.txt pm-prod-20261029-020000Z.dump.age > backup.dump
pg_restore --list backup.dump > /dev/null            # the file is readable
createdb pm_restored && pg_restore --no-owner -d pm_restored backup.dump
```

### Rehearse it (every quarter)

1. Download the latest backup.
2. Deploy a scratch stack with the same `AUDIT_HMAC_KEY`. Use another project name and port, for example
   `docker compose -p pm-drill`.
3. Restore through **Restore from a backup**.
4. Sign in, open a vault and an attachment, and check the audit log.
5. Remove the scratch stack: `docker compose -p pm-drill down -v`.
6. Note the date and how long it took.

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

- Database or Redis password: change in `deploy/.env`, then `docker compose up -d` (recreates the containers that use it).
- `SETUP_TOKEN`: only used for first run and restore on a new server, but production requires it to be set, so
  replace it with a new random value instead of deleting it.
- `AUDIT_HMAC_KEY`: do not rotate. It seals people's two-step secrets and backup destination credentials, and keys
  the audit chain; a new key locks everyone out of two-step sign-in, stops every backup destination from opening, and
  makes older backups refuse to restore (`KEY_MISMATCH`).
