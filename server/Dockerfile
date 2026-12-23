# Monolith image: all twelve services and the web app in one container.
#   docker build -f server/Dockerfile -t mom/server .
#
# "base" and "deps" must stay byte-identical to those in the root Dockerfile and
# apps/web/Dockerfile (see the note there): one shared package download for all images.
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
COPY . .
RUN pnpm install --offline --frozen-lockfile --filter "@mom/server..." --filter "@mom/web..."
RUN pnpm --filter @mom/server build && pnpm --filter @mom/web build
RUN pnpm --filter @mom/server deploy --prefer-offline --prod --legacy /out \
 && cp -r server/dist /out/dist \
 && cp -r apps/web/dist /out/web

FROM node:22-slim AS runtime
ENV NODE_ENV=production MOM_PORT=8000 MOM_WEB_DIST=/app/web
WORKDIR /app
COPY --from=build --chown=node:node /out ./
USER node
EXPOSE 8000
CMD ["node", "--enable-source-maps", "dist/main.js"]
