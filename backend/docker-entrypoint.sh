#!/bin/sh
# Backend container entrypoint: apply pending SQL migrations, then run the API.
#
# scripts/migrate.js is the compiled form of scripts/migrate.ts; it resolves
# the SQL files at path.resolve(__dirname, '../migrations') = /app/migrations
# inside this image (see Dockerfile). The runner is idempotent (rows are
# tracked in schema_migrations), so every container start is safe.
# set -e: a failed migration aborts startup instead of serving traffic.
set -e
node scripts/migrate.js
exec node dist/index.js
