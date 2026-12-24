# ---------------------------------------------------------------------------
# SCD frontend — React SPA built by Vite, served by nginx.
# Multi-stage: node builds the static bundle; nginx serves it and proxies
# /api to the backend container (see nginx.conf). No secrets are involved
# at build time (the client calls the same-origin relative path /api).
# ---------------------------------------------------------------------------

FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json vite.config.ts index.html ./
COPY src ./src
# "build" runs tsc --noEmit (strict) then vite build -> dist/
RUN npm run build

FROM nginx:1.27-alpine AS runtime
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist /usr/share/nginx/html
EXPOSE 80
# BusyBox wget ships with nginx:alpine; index.html is always present.
HEALTHCHECK --interval=10s --timeout=5s --retries=5 --start-period=5s \
  CMD wget -q -O /dev/null http://127.0.0.1/ || exit 1
