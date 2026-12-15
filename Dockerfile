# One image per service (independent deployability, docs/09 §9.12):
#   docker build --build-arg SERVICE=organization -t mom/organization .
# The same image runs every process of the service; the command selects it:
#   node dist/all.js (default: migrations, API, relay, consumers and maintenance in one process)
#   or one process: dist/main.js | dist/relay.js | dist/consumers.js | dist/maintain.js |
#   dist/migrate.js | dist/cli.js
#
# The "base" and "deps" stages must stay byte-identical to those in
# apps/web/Dockerfile: BuildKit then runs them once for all images of a
# `docker compose build`, so the registry is hit by one download instead of
# one per image (parallel downloads overwhelmed Docker Desktop's DNS).
FROM node:22-slim AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=true COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable
WORKDIR /repo

# Every package in the lockfile, into the store in this layer. Depends only on
# the lockfile, so source changes do not download again.
FROM base AS deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
RUN pnpm fetch

FROM deps AS build
ARG SERVICE
COPY . .
RUN pnpm install --offline --frozen-lockfile --filter "@mom/${SERVICE}-service..."
RUN pnpm --filter "@mom/${SERVICE}-service" build
# Legacy deploy re-resolves workspace packages' dependencies instead of reading
# the lockfile, so it needs registry metadata: prefer-offline, not offline.
RUN pnpm --filter "@mom/${SERVICE}-service" deploy --prefer-offline --prod --legacy /out \
 && cp -r "services/${SERVICE}/dist" /out/dist

FROM node:22-slim AS runtime
ENV NODE_ENV=production MOM_PORT=8000
WORKDIR /app
COPY --from=build --chown=node:node /out ./
USER node
EXPOSE 8000
CMD ["node", "--enable-source-maps", "dist/all.js"]
