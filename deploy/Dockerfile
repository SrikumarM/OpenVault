# Builds both services from the monorepo root:
#   docker build -f deploy/Dockerfile --target api -t pm-api .
#   docker build -f deploy/Dockerfile --target web -t pm-web .
# Images keep the full workspace (including dev dependencies) so `prisma migrate deploy` can run at start.
# Pruning to production-only dependencies is a later hardening step.
FROM node:22-alpine AS base
RUN apk add --no-cache openssl && corepack enable
WORKDIR /repo

FROM base AS build
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages ./packages
COPY apps ./apps
RUN pnpm install --frozen-lockfile
RUN pnpm --filter @pm/shared-types build \
 && pnpm --filter @pm/validation build \
 && pnpm --filter @pm/authorization build \
 && pnpm --filter @pm/crypto build
RUN pnpm --filter @pm/api exec prisma generate && pnpm --filter @pm/api build
ARG API_ORIGIN=http://api:4000
ENV API_ORIGIN=$API_ORIGIN
RUN pnpm --filter @pm/web build

FROM build AS api
ENV NODE_ENV=production PORT=4000
USER node
WORKDIR /repo/apps/api
EXPOSE 4000
HEALTHCHECK --interval=15s --timeout=3s --retries=5 CMD wget -qO- http://127.0.0.1:4000/api/v1/health || exit 1
CMD ["sh", "-c", "pnpm exec prisma migrate deploy && node dist/main.js"]

FROM build AS web
ENV NODE_ENV=production PORT=3000 HOSTNAME=0.0.0.0
USER node
WORKDIR /repo/apps/web
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=3s --retries=5 CMD wget -qO /dev/null http://127.0.0.1:3000/login || exit 1
CMD ["pnpm", "exec", "next", "start", "-p", "3000"]
