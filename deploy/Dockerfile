# Builds both services from the monorepo root:
#   docker build -f deploy/Dockerfile --target api -t pm-api .
#   docker build -f deploy/Dockerfile --target web -t pm-web .
# Images keep the full workspace (including dev dependencies) so `prisma migrate deploy` can run at start.
# Pruning to production-only dependencies is a later hardening step.
# Alpine pinned: the backup client must match the database's major version (16), and Alpine 3.25 no longer ships it.
FROM node:22-alpine3.23 AS base
# postgresql16-client: pg_dump, pg_restore and psql for backups (ADR-019), the same major version as the database.
RUN apk add --no-cache openssl postgresql16-client && corepack enable
WORKDIR /repo

FROM base AS build
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages ./packages
COPY apps ./apps
RUN pnpm install --frozen-lockfile
RUN pnpm --filter @pm/validation build \
 && pnpm --filter @pm/authorization build \
 && pnpm --filter @pm/crypto build
RUN pnpm --filter @pm/api exec prisma generate && pnpm --filter @pm/api build
ARG API_ORIGIN=http://api:4000
ENV API_ORIGIN=$API_ORIGIN
# The sub-path the web UI is served under (e.g. /keepass), "" at the root. Baked into the build; kept as ENV so the
# server and the health check below use the same value.
ARG BASE_PATH=
ENV BASE_PATH=$BASE_PATH
RUN pnpm --filter @pm/web build

FROM build AS api
ENV NODE_ENV=production PORT=4000
USER node
WORKDIR /repo/apps/api
EXPOSE 4000
HEALTHCHECK --interval=15s --timeout=3s --retries=5 CMD wget -qO- http://127.0.0.1:4000/api/v1/health || exit 1
# No pnpm at run time: corepack would fetch it for user node on every fresh container. exec makes node PID 1, so
# SIGTERM reaches it and the shutdown hooks run.
CMD ["sh", "-c", "node_modules/.bin/prisma migrate deploy && exec node dist/main.js"]

FROM build AS web
ENV NODE_ENV=production PORT=3000 HOSTNAME=0.0.0.0
USER node
WORKDIR /repo/apps/web
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=3s --retries=5 CMD p="${BASE_PATH#/}"; p="${p%/}"; wget -qO /dev/null "http://127.0.0.1:3000/${p:+$p/}login" || exit 1
CMD ["node", "server.mjs"]
