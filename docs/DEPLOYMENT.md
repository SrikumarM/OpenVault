# Deployment

Status: **Draft.** One Compose file, `deploy/docker-compose.yml`, runs everything on one host. Profiles choose whether
PostgreSQL and Redis run here or come from servers you already have:

| Service | Profile | Runs when |
|---|---|---|
| `postgres` (PostgreSQL 16) | `local-db` | the profile is on; otherwise set `DATABASE_URL` |
| `redis` (Redis 7) | `local-redis` | the profile is on; otherwise set `REDIS_URL` |
| `api`, `web` | none | always |

Set the profiles in `deploy/.env` with `COMPOSE_PROFILES` (`.env.example` turns both on), or with `--profile` on the
command line:

| `COMPOSE_PROFILES` | Database | Cache |
|---|---|---|
| `local-db,local-redis` | container on this host | container on this host |
| `local-redis` | external (`DATABASE_URL`) | container on this host |
| `local-db` | container on this host | external (`REDIS_URL`) |
| *(empty)* | external (`DATABASE_URL`) | external (`REDIS_URL`) |

```
cd deploy
cp .env.example .env      # fill in AUDIT_HMAC_KEY, SETUP_TOKEN, and the passwords or URLs for your profiles
docker compose up -d --build
```

**Only the web UI publishes a port**; everything else talks over private networks:

| Network | Kind | Members | Why |
|---|---|---|---|
| `backend` | internal (no route to the host or the internet) | postgres, redis, api, web | database, cache and API traffic |
| `egress` | outbound only, nothing published | api | external database or cache, email (SMTP), SIEM forwarding |
| `edge` | carries the published port | web | the browser reaches the web UI; it forwards `/api` to the API |

Open `PM_PUBLIC_URL` (default `http://localhost:8090`). The port is bound to `127.0.0.1` by default (`PM_BIND`),
because the browser only runs the encryption in a secure context: plain HTTP works on `localhost` only. To serve other
machines, put your own HTTPS in front of `127.0.0.1:8090`, set `PM_PUBLIC_URL` to the https address and
`TRUST_PROXY_HOPS` to 2 (see [Allowed addresses and proxies](#allowed-addresses-and-proxies)). Keep the port on
`127.0.0.1`: clients must never reach it directly.

- **External servers:** the API reaches them through `egress`. `DATABASE_URL` and `REDIS_URL` win over the
  `POSTGRES_*` and `REDIS_PASSWORD` values, which only the local containers use. URL-encode special characters.
- **First run:** the setup page asks for `SETUP_TOKEN`. Keep it in `.env`: the API requires one in production. In
  development and tests, when it is unset, the API prints a random token to its console at each start until setup is done.
- **Data:** the `local-db` volume defaults to `pm-db_pg_data` (`PM_PG_VOLUME`), the volume of the earlier database stack,
  so accounts and vaults carry over.
- **Migrations** run when the API container starts.
- **Update:** `git pull`, then `docker compose up -d --build`. **Stop:** `docker compose down` (keeps the volume).

### Serving under a sub-path

To serve the app at `https://example.com/keepass` instead of a host of its own, set two values in `deploy/.env`:

```bash
PM_PUBLIC_URL=https://example.com   # scheme, host and port only
BASE_PATH=/keepass                  # leading and trailing slashes are optional
```

Then rebuild: `docker compose up -d --build`. The path is baked into the web image when it is built, so changing it
needs a rebuild, not only a restart. Compose passes the same value to the API, which uses it for email links, the cloud
backup sign-in return address and the path of the sign-in cookies.

- **Your proxy passes the path through unchanged.** Forward `/keepass/` to the web port as is: do not strip the prefix.
  The web UI answers only under it (`/keepass/login`, `/keepass/api/...`); everything else is a 404.
- **A shared host means full trust.** A sub-path is not a security boundary: any other app on the same scheme, host
  and port can open `/keepass` pages in a window it controls and read the unlocked vault, call the API as the signed-in
  person, and ask for the same passkeys. Share a host only with apps you trust as much as this one; prefer a host of its
  own (`keepass.example.com`).
- **Changing the path** changes the Google Drive and OneDrive return address: update the redirect URI in their app registrations ([BACKUP-RECOVERY.md](BACKUP-RECOVERY.md)). The destination
  form under Administration → Backups shows the new one.
- **Local development:** set it in the shell before `startup.bat` (`set BASE_PATH=/keepass`), so the API and the web
  UI read the same value, and open `http://localhost:3000/keepass`.

## Local development

`startup.bat` runs the API and the web UI as Node processes and only PostgreSQL and Redis in Docker, published on
localhost through the development override:

```bash
docker compose -f docker-compose.yml -f docker-compose.dev.yml up -d postgres redis
```

`PM_DB_PORT` and `PM_REDIS_PORT` pick other host ports when 5432 or 6379 are taken. These are the same containers and
volume as the full stack, so the two never run against the data at once.

## Security notes

- No database ports are published in the base file. Only containers on `backend` can reach them.
- Compose refuses to start without `AUDIT_HMAC_KEY` and `SETUP_TOKEN`; PostgreSQL refuses to start without a password. No default passwords exist.
- `.env` is git-ignored; only `.env.example` is committed.
- Containers use `no-new-privileges`. Redis keeps no persistence because it holds only ephemeral data.
- Backups run from **Administration → Backups** (ADR-019, [BACKUP-RECOVERY.md](BACKUP-RECOVERY.md)). The API image carries
  `postgresql16-client` for them; keep it at the database's major version. A run needs about twice the dump size free in
  the API container's `/tmp`. Keep `AUDIT_HMAC_KEY` with the private backup key: a restore needs the same key. The same key seals two-step secrets
  and backup destination credentials, so never change it.

## Optional: email

Set `SMTP_URL` and `SMTP_FROM` in `deploy/.env` (both or neither) and restart the stack. Use `smtp://user:pass@host:587` (STARTTLS, required in production) or `smtps://user:pass@host:465`; URL-encode special characters in the credentials. With email on, invitation links are sent to the invitee instead of being shown to the administrator, and notifications are emailed. If the SMTP server is unreachable, invitations fall back to showing the link and notification emails retry for 24 hours. See [API.md](API.md#email-optional).

## Allowed addresses and proxies

Settings → Security can restrict the whole app to a list of addresses or networks ([ADR-011](adr/011-organization-settings-and-branding.md)). Sign-in limits and the audit log use the same address. The API reads it from `X-Forwarded-For`, so the rule is:

- **The web container is a proxy too.** It appends the address connecting to it to `X-Forwarded-For` (`apps/web/server.mjs`), so the API always reads an entry the client did not write.
- **`TRUST_PROXY_HOPS` is the web container plus every proxy in front of it** that appends to `X-Forwarded-For`.
- **Web port reached directly** (browser → web → API): `TRUST_PROXY_HOPS=1`, the default. This is safe with `PM_BIND=0.0.0.0` too: whatever `X-Forwarded-For` a client sends, the API reads the address the web container saw.
- **With one HTTPS proxy of your own in front** (browser → proxy → web → API): `TRUST_PROXY_HOPS=2`. The proxy must append the client address to `X-Forwarded-For` (or replace it).
- **Too high is the dangerous mistake.** One hop more than there are proxies lets a client choose its address, which passes the allowed-address list and escapes the per-address sign-in limits. With a proxy in front, also keep the web port unpublished, so nobody can go around the proxy. One hop too few only makes every request look like it comes from the proxy.

**If you locked yourself out:** set `IP_ALLOWLIST_DISABLED=true` for the API, restart it, fix the list in Settings → Security, then remove the variable and restart again.

Item history, recycle-bin days and the unused-session time are now organization settings (Settings → Data retention). The environment values `ITEM_HISTORY_MAX`, `TRASH_RETENTION_DAYS` and `SESSION_IDLE_TIMEOUT_MINUTES` remain their defaults.
