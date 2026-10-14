# Deployment

Status: **Draft.** Everything runs on one host as three separate compose stacks that share an external Docker network.

| Stack | File | Contents | Status |
|---|---|---|---|
| 1. Database | `deploy/docker-compose.db.yml` | PostgreSQL 16, Redis 7 | Written, config validated, not yet started |
| 2. Application | `deploy/docker-compose.app.yml` | `api`, `web` | Planned |
| 3. Proxy | `deploy/docker-compose.proxy.yml` | TLS reverse proxy | Planned |

## All-in-one stack (recommended for a single host)

`deploy/docker-compose.yml` runs PostgreSQL, Redis, the API and the web UI in one stack. **Only the web UI publishes a
port**; everything else talks over private networks:

| Network | Kind | Members | Why |
|---|---|---|---|
| `backend` | internal (no route to the host or the internet) | postgres, redis, api, web | database, cache and API traffic |
| `egress` | outbound only, nothing published | api | email (SMTP) and SIEM forwarding |
| `edge` | carries the published port | web | the browser reaches the web UI; it forwards `/api` to the API |

```
cd deploy
cp .env.example .env      # fill in POSTGRES_PASSWORD, REDIS_PASSWORD, AUDIT_HMAC_KEY, SETUP_TOKEN
docker compose up -d --build
```

Open `PM_PUBLIC_URL` (default `http://localhost:8090`). The port is bound to `127.0.0.1` by default
(`PM_BIND`), because the browser only runs the encryption in a secure context: plain HTTP works on `localhost` only.
To serve other machines, put HTTPS in front (the proxy stack below) and set `PM_PUBLIC_URL` to the https address.

- **First run:** the setup page asks for `SETUP_TOKEN`. Remove the token from `.env` afterwards only if you also
  change `NODE_ENV`; the API requires one in production.
- **Data:** the database volume defaults to `pm-db_pg_data`, the volume of the earlier database stack, so accounts and
  vaults carry over. Do not run both stacks at once against it (`docker compose -f docker-compose.db.yml down` first).
- **Migrations** run when the API container starts.
- **Update:** `git pull`, then `docker compose up -d --build`. **Stop:** `docker compose down` (keeps the volume).

The three-stack layout below remains available for setups that split the database from the application.

## Shared network

The network is created once, outside every stack, so stacks can start, stop and upgrade independently:

```bash
docker network create pm-net
```

Each stack declares it as `external: true` (the name comes from `PM_NETWORK`, default `pm-net`). Containers reach each other by service name, for example `postgres:5432` and `redis:6379`.

## Start the database stack

```bash
cd deploy
cp .env.example .env          # then set POSTGRES_PASSWORD and REDIS_PASSWORD (openssl rand -base64 32)
docker compose -f docker-compose.db.yml up -d
```

For local development, with the API running outside Docker, also publish the ports on localhost only:

```bash
docker compose -f docker-compose.db.yml -f docker-compose.db.dev.yml up -d
```

## Security notes

- No database ports are published in the base file. Only containers on `pm-net` can reach them.
- Compose refuses to start if a password is unset (`${VAR:?}`). No default passwords exist.
- `.env` is git-ignored; only `.env.example` is committed.
- Containers use `no-new-privileges`. Redis keeps no persistence because it holds only ephemeral data.
- Any container on `pm-net` can reach Postgres, so only attach containers you trust. Per-stack networks can split this later.
- Backups, restore tests and the audit key escrow are still to be written in `BACKUP-RECOVERY.md`.

## Optional: email

Set `SMTP_URL` and `SMTP_FROM` in `deploy/.env` (both or neither) and restart the app stack. Use `smtp://user:pass@host:587` (STARTTLS, required in production) or `smtps://user:pass@host:465`; URL-encode special characters in the credentials. With email on, invitation links are sent to the invitee instead of being shown to the administrator, and notifications are emailed. If the SMTP server is unreachable, invitations fall back to showing the link and notification emails retry for 24 hours. See [API.md](API.md#email-optional).

## Allowed addresses and proxies

Settings → Security can restrict the whole app to a list of addresses or networks ([ADR-011](adr/011-organization-settings-and-branding.md)). The API sees the client's address through the proxies in front of it:

- **All-in-one stack** (browser → web → API): `TRUST_PROXY_HOPS=1`. This is the default in `docker-compose.yml`.
- **With the Caddy front** (browser → Caddy → web → API): set `TRUST_PROXY_HOPS=2`.

**If you locked yourself out:** set `IP_ALLOWLIST_DISABLED=true` for the API, restart it, fix the list in Settings → Security, then remove the variable and restart again.

Item history, recycle-bin days and the unused-session time are now organization settings (Settings → Data retention). The environment values `ITEM_HISTORY_MAX`, `TRASH_RETENTION_DAYS` and `SESSION_IDLE_TIMEOUT_MINUTES` remain their defaults.
