# Deployment

Status: **Draft.** Everything runs on one host as three separate compose stacks that share an external Docker network.

| Stack | File | Contents | Status |
|---|---|---|---|
| 1. Database | `deploy/docker-compose.db.yml` | PostgreSQL 16, Redis 7 | Written, config validated, not yet started |
| 2. Application | `deploy/docker-compose.app.yml` | `api`, `web` | Planned |
| 3. Proxy | `deploy/docker-compose.proxy.yml` | TLS reverse proxy | Planned |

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
