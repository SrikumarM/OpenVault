# Deployment

Status: **Draft.** Everything runs on one host, either as one all-in-one stack or as three stacks that share an external
Docker network:

| Stack | File | Contents |
|---|---|---|
| All-in-one | `deploy/docker-compose.yml` | PostgreSQL 16, Redis 7, `api`, `web` |
| 1. Database | `deploy/docker-compose.db.yml` | PostgreSQL 16, Redis 7 |
| 2. Application | `deploy/docker-compose.app.yml` | `api`, `web` |
| 3. Proxy | `deploy/docker-compose.proxy.yml` | Caddy (HTTPS) in front of `web` on `pm-net` |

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
To serve other machines, put an HTTPS proxy on the host in front of `127.0.0.1:8090` (Caddy or nginx) and set
`PM_PUBLIC_URL` to the https address. The proxy stack (`docker-compose.proxy.yml`) reaches `web` over `pm-net`, so it
works with the three-stack layout, not with this one. Keep the port on `127.0.0.1`: clients must never reach it
directly (see [Allowed addresses and proxies](#allowed-addresses-and-proxies)).

- **First run:** the setup page asks for `SETUP_TOKEN`. Keep it in `.env`: the API requires one in production. In
  development and tests, when it is unset, the API prints a random token to its console at each start until setup is done.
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
- Backups run from **Administration → Backups** (ADR-019, [BACKUP-RECOVERY.md](BACKUP-RECOVERY.md)). The API image carries
  `postgresql16-client` for them; keep it at the database's major version. A run needs about twice the dump size free in
  the API container's `/tmp`. Keep `AUDIT_HMAC_KEY` with the private backup key: a restore needs the same key. The same key seals two-step secrets
  and backup destination credentials, so never change it.

## Optional: email

Set `SMTP_URL` and `SMTP_FROM` in `deploy/.env` (both or neither) and restart the app stack. Use `smtp://user:pass@host:587` (STARTTLS, required in production) or `smtps://user:pass@host:465`; URL-encode special characters in the credentials. With email on, invitation links are sent to the invitee instead of being shown to the administrator, and notifications are emailed. If the SMTP server is unreachable, invitations fall back to showing the link and notification emails retry for 24 hours. See [API.md](API.md#email-optional).

## Allowed addresses and proxies

Settings → Security can restrict the whole app to a list of addresses or networks ([ADR-011](adr/011-organization-settings-and-branding.md)). Sign-in limits and the audit log use the same address. The API reads it from `X-Forwarded-For`, so the rule is:

- **The web container is a proxy too.** It appends the address connecting to it to `X-Forwarded-For` (`apps/web/server.mjs`), so the API always reads an entry the client did not write.
- **`TRUST_PROXY_HOPS` is the web container plus every proxy in front of it** that appends to `X-Forwarded-For`.
- **Web port reached directly** (browser → web → API, `docker-compose.yml`): `TRUST_PROXY_HOPS=1`, the default there. This is safe with `PM_BIND=0.0.0.0` too: whatever `X-Forwarded-For` a client sends, the API reads the address the web container saw.
- **With one HTTPS proxy in front** (browser → Caddy or nginx → web → API, the proxy stack with `docker-compose.app.yml`): `TRUST_PROXY_HOPS=2`, the default in `docker-compose.app.yml`. Caddy replaces any `X-Forwarded-For` the client sent; nginx needs `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;` (or `$remote_addr`).
- **Too high is the dangerous mistake.** One hop more than there are proxies lets a client choose its address, which passes the allowed-address list and escapes the per-address sign-in limits. With a proxy in front, also keep the web port unpublished, so nobody can go around the proxy. One hop too few only makes every request look like it comes from the proxy.

**If you locked yourself out:** set `IP_ALLOWLIST_DISABLED=true` for the API, restart it, fix the list in Settings → Security, then remove the variable and restart again.

Item history, recycle-bin days and the unused-session time are now organization settings (Settings → Data retention). The environment values `ITEM_HISTORY_MAX`, `TRASH_RETENTION_DAYS` and `SESSION_IDLE_TIMEOUT_MINUTES` remain their defaults.
