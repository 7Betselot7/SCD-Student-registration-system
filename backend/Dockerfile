# ---------------------------------------------------------------------------
# SCD backend — modular monolith API (all seven logical components).
# Multi-stage: compile TypeScript in the build stage; the runtime stage holds
# production dependencies only plus the compiled server, the compiled
# migration/seed scripts and the ORIGINAL SQL files at /app/migrations.
# Secrets are never baked in: DATABASE_URL, JWT_SECRET and SEED_REGISTRAR_*
# are injected by docker-compose at runtime.
# ---------------------------------------------------------------------------

FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json tsconfig.tools.json ./
COPY src ./src
COPY scripts ./scripts
# dist/        -> Express server (node dist/index.js)
# dist-tools/  -> compiled scripts/migrate.js + scripts/seed-registrar.js
#                (+ their core imports) so the runtime image needs no ts-node.
RUN npm run build && npx tsc -p tsconfig.tools.json

FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --from=build /app/dist ./dist
COPY --from=build /app/dist-tools/scripts ./scripts
COPY --from=build /app/dist-tools/src ./src
# Original migration SQL files at the exact path migrate.ts expects:
# scripts/migrate.js -> path.resolve(__dirname, '../migrations') = /app/migrations
COPY migrations ./migrations
COPY docker-entrypoint.sh ./docker-entrypoint.sh

RUN chmod +x /app/docker-entrypoint.sh \
  && mkdir -p /app/uploads \
  && chown node:node /app/uploads

USER node
EXPOSE 4000
# docker-compose supplies DATABASE_URL/JWT_SECRET/etc. and runs a healthcheck
# against GET /api/health (200 only when the API and PostgreSQL respond).
ENTRYPOINT ["/app/docker-entrypoint.sh"]
