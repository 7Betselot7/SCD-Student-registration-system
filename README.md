# SCD P7 — Student Registration and Approval System

Addis Ababa Science and Technology University — SWEG5107 Software Component Design.

Online student application system: applications, document uploads, registrar
review, Chapa Test Mode registration-fee payment (hosted checkout, verified
server-side), event-triggered notifications and
application-status reports. Backend is a **modular monolith** (seven logical
components in one Express process); frontend, backend and database run as three
separate containers.

See `docs/ARCHITECTURE.md` (components, interfaces, patterns) and
`docs/IMPLEMENTATION_PLAN.md` (task sequence).

## Repository layout

```
backend/    Express + TypeScript API, SQL migrations, Jest tests
frontend/   React + Vite + TypeScript SPA — student + registrar portals
docs/       Architecture and implementation plan
docker-compose.yml   PostgreSQL + backend + frontend (three containers)
```

## Prerequisites

- Node.js 20+ and npm (for development and tests)
- Docker with Compose (runs the complete application)

## Setup

```bash
cp .env.example .env          # then set a real JWT_SECRET (openssl rand -hex 32)
npm install --prefix backend
npm install --prefix frontend
```

## Database

```bash
docker compose up -d          # starts PostgreSQL with a persistent volume
npm run migrate --prefix backend   # applies pending SQL migrations
```

## Execution modes

Choose **one** mode for working on the project — starting both at the same
time runs two copies of every service and is almost never what you want.

**Local development** — PostgreSQL runs in Docker; frontend and backend run
locally on your machine (started together with `concurrently`):

- Start: `docker compose up -d db`, then `npm run dev`
- Access the application through the Vite dev URL `http://localhost:5173`

**Docker deployment** — frontend, backend and PostgreSQL all run in Docker
(images built by Compose):

- Start: `docker compose up -d`
- Access the application at `http://localhost:8080`

## Local development

PostgreSQL runs in Docker; the frontend and backend run locally. The root
`package.json` uses `concurrently` to start both dev servers in one
terminal.

1. Start the PostgreSQL container:

   ```bash
   docker compose up -d db
   ```

2. Install the root dependencies if necessary (one-time — installs
   `concurrently`):

   ```bash
   npm install
   ```

3. Start both development servers:

   ```bash
   npm run dev
   ```

   - Vite serves the frontend at `http://localhost:5173` and proxies
     `/api` requests to the backend at `http://localhost:4000`.
   - Express serves the backend API at `http://localhost:4000`.
   - `Ctrl+C` stops both development processes.

To run only one of them instead:

```bash
npm run dev:frontend   # Vite only → http://localhost:5173
npm run dev:backend    # Express only → http://localhost:4000
```

## Run with Docker (Task 13)

Three separate images (PostgreSQL, backend, frontend) orchestrated by Docker
Compose; nginx serves the built SPA and proxies `/api` to the backend.

```bash
# One-time: ensure .env contains JWT_SECRET (and optionally
# SEED_REGISTRAR_EMAIL / SEED_REGISTRAR_PASSWORD for the seed script)
docker compose up -d --build

# App: http://localhost:8080  (override with FRONTEND_PORT=xxxx)
# API health through nginx: http://localhost:8080/api/health

# Registrar bootstrap (idempotent; refuses when env vars are missing)
# (pending SQL migrations already ran automatically in the entrypoint)
docker compose exec backend node scripts/seed-registrar.js

docker compose ps          # all three services healthy
docker compose stop        # stop (keeps data)
```

Notes:

- **Data is persistent:** the named volumes `scd_pgdata` (database) and
  `scd_uploads` (uploaded documents) survive restarts and container
  recreation. Never run `docker compose down -v` on this project — it would
  delete them.
- The backend runs pending SQL migrations from `/app/migrations` on every
  startup (already-applied files are skipped; no-op on an existing database).
- `POSTGRES_*`/`DATABASE_URL` defaults are local-dev only; real secrets come
  from `.env`, which is excluded from images by `.dockerignore`.

## Testing the Application

> **LOCAL DEVELOPMENT / DEMO ONLY** — every credential on this page is a
> synthetic demo value for manual testing of this project on your own
> machine. It is not a production secret. Never reuse these values outside
> local development, and never put real secrets in the README or commit a
> real `.env` (`.env` is gitignored).

**Application URL:** `http://localhost:8080`

### Start the stack

```bash
docker compose up -d --build     # first run (builds both images)
docker compose up -d             # subsequent runs
docker compose ps                # db, backend and frontend must be healthy
```

SQL migrations run automatically in the backend entrypoint. The demo
registrar is seeded by the (idempotent) script — re-run it any time:

```bash
docker compose exec backend node scripts/seed-registrar.js
# → Registrar seeded: registrar-demo@scd.test   (or "already exists (no change)")
```

### Log in as a student (existing account)

1. Open `http://localhost:8080` → the **Sign in** screen.
2. Enter the student's email and password → **Sign in**.
3. You land on `#/applications` (the student portal).

Students sign in on the same screen as registrars; the role in the account
decides where you are sent.

### Create a student account (registration)

1. Open `http://localhost:8080` → **Sign in** screen → link to
   `#/register` (**Create student account**).
2. Fill **Full name**, **Email**, **Password** → **Create account**.
3. The account is created with the **student** role, but registration does
   **not** log you in: you are returned to **Sign in** with the notice
   *"Account created. Sign in to continue."* (the register response
   contains no token, so no session is created).
4. Sign in with the new email and password to reach `#/applications`.

Registration is public and always creates students — registrar accounts can
only be created by the seed script.

### Log in as a registrar (demo)

On the **Sign in** screen at `http://localhost:8080`:

| Field    | Value                  |
|----------|------------------------|
| Email    | `registrar-demo@scd.test` |
| Password | `RegistrarDemo2026!`   |

You land on `#/registrar` (the review queue). The same credentials work via
the API: `POST http://localhost:8080/api/auth/login`
(`{"email":"registrar-demo@scd.test","password":"RegistrarDemo2026!"}` →
`200` with a bearer token). These demo credentials are seeded from
`SEED_REGISTRAR_*` in `.env` (see `.env.example`); the seed script never
modifies existing accounts.

### Available functionality

**Student portal** (`#/applications`, `#/applications/:id`, `#/notifications`)

- Create and edit draft applications (**New application** → **Create draft**)
- Upload supporting documents (PNG/JPG/PDF, max 5 MB) and download them back
- **Submit for review**; **Resubmit for review** after a return
- Track status, progress rail and full status history
- **Pay registration fee** (Chapa Test Mode hosted checkout — redirect to
  Chapa, return, then the backend verifies the payment against the Chapa
  API before anything is confirmed) and view the receipt
- Notifications with unread badge and mark-as-read

**Registrar portal** (`#/registrar`, `#/registrar/applications/:id`,
`#/registrar/reports`, plus the shared `#/notifications`)

- Review queue with clickable status tally filters (default: Submitted)
- Decision form: **Approve**, **Return for adjustment**, **Reject** —
  each with an inline confirmation; a comment is **required** when
  returning (optional otherwise, max 2000 characters)
- Read-only detail view: history, documents (download), payment (read-only)
- Reports: live status/date filters, summary counts and **Download Excel**
- Role guards: students are sent away from `#/registrar…`, registrars from
  `#/applications…`

### Complete example testing workflow

1. `docker compose up -d --build`, open `http://localhost:8080`.
2. **Register** a student (e.g. `demo.student@scd.test` / any ≥8-char
   password) → **Create account** → you are returned to **Sign in**
   (registration does not create a session) → sign in with the new
   credentials.
3. As the student: **New application** → enter a program name →
   **Create draft** → open it → upload a small PNG/PDF →
   **Submit for review**.
4. Sign out. **Sign in** as `registrar-demo@scd.test` → `#/registrar`
   shows the application under *Submitted* → open it → choose
   **Return for adjustment**, add a comment, confirm (or **Approve**
   directly).
5. Sign in as the student → the application is *Needs adjustment* →
   **Edit** the program name → **Resubmit for review**.
6. As the registrar, **Approve** it. As the student the status is
   *Approved* → **Pay registration fee** → the browser opens the Chapa
   hosted checkout (Test Mode) → complete the sandbox payment there →
   you return to `#/payment-return`, where the backend verifies the
   payment with Chapa → status becomes *Registered* and a receipt with
   the provider transaction id appears. If the checkout is abandoned, the
   payment panel offers **Continue to Chapa checkout** and
   **Check payment status** (backend verification).
7. Check `#/notifications` for both roles (events fire for submit, review
   decisions, payment and registration).
8. As the registrar open `#/registrar/reports`, filter by status/date and
   **Download Excel**.

Stop with `docker compose stop` (data persists in the `scd_pgdata` and
`scd_uploads` volumes — never run `docker compose down -v`).

## Test

```bash
npm test --prefix backend        # Jest unit + API tests for all seven components (23 suites, 596 tests)
npm run typecheck --prefix backend
npm run build --prefix frontend  # production build
```

Integration tests need the local PostgreSQL container and run separately:

```bash
docker compose up -d db
npm run test:integration --prefix backend   # real-DB tests: review/payment journeys, review/payment concurrency, payment recovery, notifications, reports, onboarding (7 suites, 46 tests; tests/ stays DB-free)
```

## Health endpoint

`GET http://localhost:4000/api/health` → `200 { "status": "ok", "database": "up" }`
(or `503` with `"database": "down"` when PostgreSQL is unreachable).

## Authentication (Task 2)

- `POST /api/auth/register` — public; always creates a **student** (`{ name, email, password }`)
- `POST /api/auth/login` — returns `{ token, user }` (`{ email, password }`)
- `GET /api/auth/me` — requires `Authorization: Bearer <token>`

### Seed the first registrar

The registrar is never created through the API. Provide credentials via
environment variables (never hardcode them):

```bash
SEED_REGISTRAR_EMAIL=registrar@example.edu \
SEED_REGISTRAR_PASSWORD='choose-a-strong-password' \
npm run seed:registrar --prefix backend
```

The script refuses to run when either variable is missing and is idempotent
(re-running does not create duplicates). It never modifies an existing
account. For local development, `.env.example` ships with the demo pair
used in [Testing the Application](#testing-the-application).

## Applications (Task 3)

All endpoints require `Authorization: Bearer <token>` (401 without). Students
only ever see their own applications (404 for someone else's id); registrars
may list and read all. Student-only: create, edit, submit, resubmit (403 for
registrars).

- `POST /api/applications` — create a draft (`{ program_name }` → 201)
- `GET /api/applications` — list own (student) or all (registrar)
- `GET /api/applications/:id` — read one (`400` for a non-numeric id)
- `PATCH /api/applications/:id` — edit `program_name` while status is
  `draft` or `needs_adjustment` (409 otherwise)
- `POST /api/applications/:id/submit` — `draft` → `submitted` (409 otherwise)
- `POST /api/applications/:id/resubmit` — `needs_adjustment` → `submitted`
  (409 otherwise; history action `resubmit`, event `application.resubmitted`)
- `GET /api/applications/:id/history` — status history, oldest first

Status can never be set from a request body; every transition is written to
`application_status_history` in the same transaction.

## Payments (Task 7 — Chapa Test Mode)

**Chapa API v2 Hosted Checkout, Test Mode only — no real money.** Amount and
currency come from server config (`PAYMENT_FEE_AMOUNT` / `PAYMENT_FEE_CURRENCY`,
default `5000 ETB` → `500000` minor units sent to Chapa); merchant references
and idempotency keys are generated server-side and request bodies can never
supply amounts. Both POST endpoints are **student-only**; the list endpoint
also admits registrars. Credentials live in `.env`
(`CHAPA_PRIVATE_KEY`, `CHAPA_WEBHOOK_SECRET`, `CHAPA_RETURN_URL` — see
`.env.example`); the backend **starts without them** and payment initiation
fails safely with `503` until they are set. `CHAPA_RETURN_URL` must be an
absolute **https://** URL (no default; plain `http://localhost` is never
used silently — run an HTTPS tunnel such as `ngrok http 8080` for local
testing, see `docs/PAYMENT_INTEGRATION.md`). Live keys (`CHAPA_LIVE_…`) are
rejected. See `docs/PAYMENT_INTEGRATION.md` for the full flow.

- `POST /api/applications/:applicationId/payments` — opens the hosted
  checkout: creates the pending payment, moves `approved` → `payment_pending`
  (409 for any other status or when a payment is already pending; the
  request body is ignored) → 201 `{ payment, application }` with
  `payment.checkoutUrl` (browser redirects there). A provider outage leaves
  the attempt pending (502) so a retry resumes the SAME attempt with the
  same idempotency key.
- `POST /api/payments/:paymentId/verify` — asks Chapa for the
  **authoritative** status (browser return parameters are never trusted)
  and applies it → 200 `{ payment, application, providerStatus, changed }`:
  `SUCCESS` confirms the payment and moves `payment_pending` → `registered`;
  `FAILED`/`CANCELLED` return the application to `approved` (retry allowed);
  `PENDING`/`AUTH_NEEDED` leave the attempt open; duplicate verification of
  a final payment is idempotent (200, `changed: false`).
- `POST /api/webhooks/chapa` — Chapa's callback, authenticated by the
  `x-chapa-signature` HMAC-SHA256 header (raw body, constant-time compare,
  no JWT). Every event re-verifies with the Chapa API before any state
  change; live-mode events are rejected (403); Chapa-retryable conditions
  answer 503.
- `GET /api/applications/:applicationId/payments` — payment history, oldest
  first → 200 `{ payments: [...], fee: { amount, currency } }` (owner student
  or any registrar).

History actions written: `payment_initiated`, `payment_confirmed`,
`payment_failed`. Only `approved` applications may initiate payment.

## Reports (Task 9)

Both endpoints are **registrar-only** (401 without a token, 403 for
students) and accept the same optional filters: `status` (one of the seven
persistent statuses), `fromDate` and `toDate` (inclusive bounds on
`created_at`; date-only values cover the whole UTC day).

- `GET /api/reports/applications.xlsx` — Excel export (ExcelJS) of the
  filtered applications; fixed filename `applications-report.xlsx`; columns:
  ID, Student ID, Program Name, Status, Submitted At, Created At, Updated At
- `GET /api/reports/summary` — `{ total, byStatus }` counts for the same
  filters; `byStatus` always includes all seven statuses (zeros included)
  and `total` equals their sum

Invalid status/date/range values return `400` (validation is owned by the
Application Management `getReportRows` port).

## Student portal (Task 11)

React 18 SPA with plain CSS, a dependency-free hash router and React state
only (no state library, no UI framework). It covers the whole student
journey: register → login (JWT session stored under the versioned
localStorage key `scd.session.v1`) → create/edit drafts → upload and
download supporting documents → submit and resubmit → status, progress rail
and history → payment initiation with redirect to the Chapa hosted
checkout, return-page backend verification and receipt →
notifications with an unread badge and mark-as-read. Registrar screens are
covered by Task 12 below. Every request goes through one API client that
mirrors `docs/openapi.yaml` exactly — paths, envelopes and field casing are
cross-checked against the spec (see `docs/reports/TASK-11-STUDENT-FRONTEND.md`).

## Registrar portal (Task 12)

The registrar role gets its own screens in the same SPA: `#/registrar`
(review queue), `#/registrar/applications/:id` (detail with the
approve / return-for-adjustment / reject form — inline confirmation states
the consequence of each decision, and the panel stays busy until the server
answers so a decision cannot fire twice), `#/registrar/reports`
(live-filterable status summary and an Excel download that uses the current
filters) and role-aware notifications. The queue lists every application
with a clickable status tally as the filter (default: submitted) and shows
only `Student #id` — never names or emails. The detail page reuses the
shared history, payment and document components in registrar form (payment
read-only, no upload controls). Role guards send each account to its home
screen (`student → #/applications`, `registrar → #/registrar`) and refuse
the other portal's routes. See `docs/reports/TASK-12-REGISTRAR-FRONTEND.md`.

## Status

Authentication, Application Management, Documents, Review, Payment Adapter,
Notifications, Report Management, the API contract, the student frontend
and the registrar frontend are implemented (see `docs/reports/` and the
plan). `docs/openapi.yaml`
(OpenAPI 3.1.0) documents all 23 implemented operations and is enforced by
contract tests — both the spec-integrity suite and the real-PostgreSQL
review/payment journey suite. Docker images, Docker Compose and the full
end-to-end verification through `http://localhost:8080` are complete (see
`docs/reports/TASK-13-DOCKER-PACKAGING.md`). Remaining: UML diagram,
GitHub Actions CI and final documentation.
