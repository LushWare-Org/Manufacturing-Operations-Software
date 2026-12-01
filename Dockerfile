# One image per service (independent deployability, docs/09 §9.12):
#   docker build --build-arg SERVICE=organization -t mom/organization .
# The same image runs every process of the service; the command selects it:
#   node dist/main.js | dist/relay.js | dist/consumers.js | dist/migrate.js | dist/cli.js
FROM node:22-slim AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=true
RUN corepack enable
WORKDIR /repo

FROM base AS build
ARG SERVICE
COPY . .
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile --filter "@mom/${SERVICE}-service..."
RUN pnpm --filter "@mom/${SERVICE}-service" build
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm --filter "@mom/${SERVICE}-service" deploy --prod --legacy /out \
 && cp -r "services/${SERVICE}/dist" /out/dist

FROM node:22-slim AS runtime
ENV NODE_ENV=production MOM_PORT=8000
WORKDIR /app
COPY --from=build --chown=node:node /out ./
USER node
EXPOSE 8000
CMD ["node", "--enable-source-maps", "dist/main.js"]
