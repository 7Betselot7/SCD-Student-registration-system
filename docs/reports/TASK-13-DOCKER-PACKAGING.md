# Task 13 — Docker Packaging

**Branch:** `task/13-docker-packaging` (base: `663e9b8`, Task 12 HEAD)
**Date:** 2026-12-22
**Scope:** three separate Docker images (PostgreSQL, backend, frontend),
Docker Compose orchestration, nginx static + `/api` proxy on
`http://localhost:8080`, health checks, persistent volumes, migration and
registrar-seeding safeguards, document preservation, and full end-to-end
verification through the compose stack. No business-logic changes, no new
dependencies, no commits (per instructions).

## 1. Architecture and files

```
backend/Dockerfile          multi-stage: npm ci + tsc (prod) → runtime image
backend/tsconfig.tools.json NEW — compiles scripts/ to dist-tools/ (tsc -p)
backend/docker-entrypoint.sh NEW — node scripts/migrate.js then exec dist/index.js
backend/.dockerignore       excludes .env*, tests, coverage, node_modules, uploads
frontend/Dockerfile         node build → nginx:1.27-alpine serving dist/
frontend/nginx.conf         NEW — SPA fallback + /api proxy (resolver at request time)
frontend/.dockerignore      excludes .env*, node_modules
docker-compose.yml          + name: scd, backend, frontend, uploads volume
.gitignore                  + dist-tools/
README.md                   + "Run with Docker (Task 13)" section, Status update
```

Images: `scd-backend:latest`, `scd-frontend:latest`, `postgres:16-alpine`
(pulled). Compose project pinned to `name: scd` so the existing `scd-db`
container and `scd_pgdata` volume are reused. Exactly three services:
`db` (host port `${POSTGRES_PORT:-5432}`), `backend` (internal only —
no host port), `frontend` (`${FRONTEND_PORT:-8080}:80`).
`depends_on: service_healthy` chains db → backend → frontend.

## 2. Key decisions

1. **Backend image is multi-stage** — dev dependencies only in the build
   stage; runtime has production deps, `dist/`, `dist-tools/scripts` (migrate,
   seed-registrar), `dist-tools/src`, and all four SQL files at
   `/app/migrations` (matches `path.resolve(__dirname, '../migrations')` in
   `scripts/migrate.ts`, which is unmodified). Runs as non-root `node`.
2. **nginx resolves `backend` at request time** (`resolver 127.0.0.11` +
   `set $api_backend …; proxy_pass $api_backend;`) — the container starts
   and serves the SPA even when the backend is not up yet (returns 502 for
   `/api`, stays healthy), instead of dying with `host not found in upstream`.
3. **`db:` block byte-identical to the previous compose file** — verified
   with `docker compose --dry-run up -d db` (`Container scd-db Running`, no
   recreate) before the real `up`.
4. **Entry point vs. direct invocation** — container startup uses the image
   entrypoint (migrate then serve); ad-hoc migrate runs use
   `--entrypoint node … scripts/migrate.js` so migrations are never applied
   twice in one invocation.
5. **Upload size layering** — nginx `client_max_body_size 8m` sits above the
   backend's 5 MB Multer limit, so oversized files reach the backend and get
   a precise JSON 413; bodies over 8 MB are rejected by nginx itself.
6. **Document copy is no-clobber** — `cp -an` from a read-only host mount
   into the `scd_uploads` volume (mounted at `/app/uploads`), run as `node`;
   source files are never modified (host SHA-256 compared before/after).

## 3. Verification results (actually executed)

**Phase 0 — baseline (before any change):**
- `scd-db` ID `25e0a842…d402`, config-hash `184427c9…6fe`, volume `scd_pgdata`;
  counts users 25 / applications 31 / documents 11 / notifications 444 /
  payments 15; migrations 001–004; port 8080 free.
- Backup: `Temp/opencode/task13/scd-backup-pre-docker.sql` (104 KB, 9 tables).

**Phase 1 — backend image:**
- `tsc -p tsconfig.tools.json` ✓ (dist-tools/scripts + src/core), `npm run build` ✓;
  image built (404 MB) with 4 SQL files, both scripts, user `node`.
- Direct migrate against the live DB: `skip 001…004 (already applied)`,
  `Migrations complete.`, exit 0.
- Throwaway DB apply: `applied 001…004`, `schema_migrations`=4; throwaway
  removed; `scd-db` still 4 migrations.

**Phase 2 — frontend image:**
- Standalone smoke (compose network): `index:200`; with backend down
  `/api/health` → 502, nginx stays up (0 emerg errors).

**Phase 3 — compose stack:**
- `docker compose up -d --build` → all three services **healthy**; backend
  logs show `skip 001…004` on startup (container-startup safeguard 1 ✓).
- `scd-db` ID **and** config-hash unchanged (safeguard 3 ✓); counts unchanged.
- `http://localhost:8080/` → 200 (SPA); `http://localhost:8080/api/health`
  → `200 {"status":"ok","database":"up"}` through nginx.

**Phase 4 — seeding, documents, journeys:**
- `docker compose exec backend node scripts/seed-registrar.js` →
  `Registrar already exists (no change)`, exit 0 (idempotent).
- Empty `SEED_REGISTRAR_*` → refusal message, exit 1.
- Copy: volume `0 → 11` files (`cp -an`, as `node`, source `:ro`); all 11
  volume SHA-256 == host SHA-256; host re-hash identical (unchanged).
- Downloads: **11/11** DB documents → HTTP 200, size == `size_bytes`,
  sha256 == host file, through nginx (safeguard 2 ✓).
- API journey via `:8080`: **86/86**.
- Registrar UI journey (headless Edge/CDP) via `:8080`: **34/34**.
- Student regression journey via `:8080`: **21/21**.
- Size limits via `:8080`: 9 MB unauthenticated → nginx **413**; ~6 MB
  authenticated PNG → backend **413 JSON** (passed nginx, hit Multer);
  1×1 PNG → **201**. **5/5**.

**Phase 5 — persistence, hygiene, git:**
- `docker compose up -d --force-recreate backend frontend` (db untouched,
  `Up 3 hours`): all healthy; `scd-db` ID/hash still identical; counts only
  **grew** from journeys (users 30 / applications 39 / documents 14 /
  notifications 494 / payments 18 — additive, nothing lost); re-verified
  downloads **14/14** (the original 11 still byte-identical to the host).
- Secrets: `.env` files in images **0**; JWT/seed-password value occurrences
  in images **0**, in backend/frontend logs **0**.
- `git status`: exactly the 9 task files; `git diff --check` clean; no
  commits made.

## 4. Files changed by this task

| File | Change |
|------|--------|
| `docker-compose.yml` | rewritten: `name: scd`, `backend`, `frontend`, `uploads` volume (`db:` block byte-identical) |
| `backend/Dockerfile` | NEW — multi-stage production image |
| `backend/tsconfig.tools.json` | NEW — compiles `scripts/` to `dist-tools/` |
| `backend/docker-entrypoint.sh` | NEW — migrate then serve |
| `backend/.dockerignore` | NEW |
| `frontend/Dockerfile` | NEW — Vite build → nginx |
| `frontend/nginx.conf` | NEW — SPA + `/api` proxy |
| `frontend/.dockerignore` | NEW |
| `.gitignore` | `dist-tools/` |
| `README.md` | Docker run section + Status update |
| `docs/reports/TASK-13-DOCKER-PACKAGING.md` | this report |

## 5. Known limitations

- **Pre-existing credential mismatch:** `.env` holds
  `SEED_REGISTRAR_EMAIL=registrar@example.edu` with a 10-char password, but
  that account (created 2026-12-16) does not match it (verified with bcrypt
  compare → false). The seed script never updates existing rows, so login
  verification used the other seeded registrar `registrar@scd.test`
  (created by the seed script on 2026-12-21, the same account the Task 11/12
  journeys use). Not caused by this task; no DB rows were modified.
- Journeys and size tests **created** synthetic users/applications/documents
  (counts grew); nothing was deleted or altered.
- A standalone `docker run` of the frontend on the **default bridge** cannot
  resolve container names (no embedded DNS at 127.0.0.11) — a test-harness
  artifact only; on the compose network (`scd_default`) resolution works.
- Local dev servers (`npm run dev` on :4000/:5173) may still be running;
  they are independent of the compose stack (backend publishes no host port).
