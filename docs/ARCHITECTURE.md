# Architecture — Student Registration and Approval System

Modular monolith with seven logical components. One backend deployable exposes a
REST API (OpenAPI contract); components inside communicate through explicit
provided/required interfaces, one-way dependencies and a shared in-process event bus.

> **Logical components ≠ containers.** The seven components below are code modules
> inside the single backend process. Only frontend, backend and database are
> independently deployable containers (see §8).

## 1. Components and responsibilities

| # | Component | Responsibility |
|---|-----------|----------------|
| 1 | Authentication | Register/login users, hash passwords (bcrypt), issue/verify JWTs, enforce roles (`student`, `registrar`). |
| 2 | Application Management | Create, edit, submit, resubmit and query applications; owns the application state machine; exposes the read interface used by reports. |
| 3 | Document Management | Upload, validate, store, list and download application documents (Multer, type/size limits). |
| 4 | Review Workflow | Registrar decisions: approve, reject, return-for-adjustment; drives status transitions via Application Management. |
| 5 | Payment Adapter | Chapa Test Mode hosted-checkout registration-fee payment for approved applications only; the backend verifies every payment with the Chapa API (never trusts the browser); never touches real money. |
| 6 | Notification | Reusable sink for event-triggered notifications (in-app records); subscribes to bus events. |
| 7 | Report Management | Reusable application-status reports (ExcelJS) with status/date-range filters; reads data through Application Management's read interface. |

Shared infrastructure (not a business component): **`core/EventBus`** (`publish` /
`subscribe`, §4) and `core/` config/db/errors.

### Application state machine (owned by Application Management)

Persistent status enum: `draft | submitted | needs_adjustment | approved | rejected |
payment_pending | registered`. **There is no persistent `resubmitted` status.**

| From | Action | To | Actor |
|------|--------|-----|-------|
| draft | submit | submitted | student |
| submitted | approve | approved | registrar |
| submitted | reject | **rejected (final)** | registrar |
| submitted | return | needs_adjustment | registrar |
| needs_adjustment | resubmit | submitted | student |
| approved | payment_initiated | payment_pending | student (via payment adapter) |
| payment_pending | payment_confirmed | registered | student (via payment adapter) |
| payment_pending | payment_failed | approved (retry allowed) | student (via payment adapter) |

Workflow rules (canonical):
- Draft → Submitted.
- Submitted → Approved, Rejected, or Needs Adjustment.
- Needs Adjustment → Resubmitted → Submitted. **Resubmission is an action**: the
  `resubmit` transition writes a `resubmit` row to `application_status_history`
  and publishes the `application.resubmitted` event, then sets the current status
  back to `submitted`. `resubmitted` is never stored as the application's current
  status and is not part of the status enum.
- Approved → Payment Pending → Registered after a Chapa-verified successful payment.
- Rejected is a final state — no transitions out of `rejected`.
- **Only `approved` applications may initiate payment** — the payment-intent
  endpoint rejects any other status (409 Conflict).

## 2. Provided and required interfaces (all seven components)

Notation: `o-` provided interface (ball), `-O` required interface (socket).
Every component lists **exactly one provided interface** (its public API) and
**all required interfaces** (what it needs from others). The EventBus is
infrastructure required by publishers and subscribers; it is not counted as a
component.

### 1. Authentication Component
- **Provided interface** `o-Auth`
  - HTTP: `POST /api/auth/register` (students only), `POST /api/auth/login`,
    `GET /api/auth/me`
  - Internal port: `verifyToken(token) → { userId, role }`
  - Internal port: `requireRole(...roles)` middleware
  - Internal port: `getUserIdsByRole(role) → number[]` — user ids holding a
    role; consumed by Notification for the registrar fan-out and injected in
    `app.ts` (Notification never imports the Auth repository)
- **Required interface** `-O`
  - User persistence: `users` table via own repository (PostgreSQL)
  - Registrar bootstrap: consumes `SEED_REGISTRAR_EMAIL` / `SEED_REGISTRAR_PASSWORD`
    env vars via the seed script (§9) — no registrar is created through the API

### 2. Application Management Component
- **Provided interface** `o-Applications`
  - HTTP: `POST /api/applications` (create draft)
  - HTTP: `PATCH /api/applications/:id` (edit draft)
  - HTTP: `POST /api/applications/:id/submit`
  - HTTP: `POST /api/applications/:id/resubmit` (from `needs_adjustment`; records
    history action `resubmit`, sets status → `submitted`, publishes
    `application.resubmitted`)
  - HTTP: `GET /api/applications`, `GET /api/applications/:id`
  - Internal port: `changeStatus(id, nextStatus, reason?)` — used by Review and Payment
  - Internal port: `getById(id)`, `assertOwnership(id, userId)`
  - Internal port: **`getReportRows(filters: { status?, fromDate?, toDate? })`** —
    read interface consumed by Report Management (no other component reads the
    `applications` table)
- **Required interface** `-O`
  - `o-Auth`: `verifyToken`, `requireRole`
  - `core/EventBus`: `publish()` for `application.submitted`, `application.resubmitted`
  - **No dependency on Document Management** — submit does not perform a
    document-completeness check (deliberate simplification; avoids a circular
    dependency, since Documents already depends on Applications)

### 3. Document Management Component
- **Provided interface** `o-Documents`
  - HTTP: `POST /api/applications/:id/documents` (multipart, Multer)
  - HTTP: `GET /api/applications/:id/documents`
  - HTTP: `GET /api/documents/:id/download`
  - Internal port: `listByApplication(appId)`
- **Required interface** `-O`
  - `o-Auth`: `verifyToken`, `requireRole`
  - `o-Applications`: `assertOwnership(id, userId)` (upload target must exist and
    belong to caller) — **one-way dependency**: Documents → Applications only
  - Constraints enforced here: allowed types PDF/JPG/PNG, max size 5 MB

### 4. Review Workflow Component
- **Provided interface** `o-Review`
  - HTTP: `POST /api/applications/:id/review`
    body `{ decision: "approve" | "reject" | "return", comment }` — registrar only
  - Internal port: `decide(applicationId, decision, comment, decidedBy)`
- **Required interface** `-O`
  - `o-Auth`: `verifyToken`, `requireRole("registrar")`
  - `o-Applications`: `changeStatus`, `getById` (status must be `submitted`)
  - `core/EventBus`: `publish()` for `review.decided`

### 5. Payment Adapter Component (Chapa API v2 Hosted Checkout, Test Mode)
- **Provided interface** `o-Payments`
  - HTTP: `POST /api/applications/:applicationId/payments` — **student only**
    (`authenticate` + `requireRole("student")`); **request body is ignored**
    (amount, currency and references are server-generated from
    `PAYMENT_FEE_AMOUNT`/`PAYMENT_FEE_CURRENCY`, default `5000 ETB` =
    `500000` minor units); **409 unless status = approved** (or a payment is
    already pending); **503** when `CHAPA_PRIVATE_KEY` is unset (checked
    before any local write); on success status → `payment_pending`, history
    action `payment_initiated` (actor = student), then Chapa hosted-checkout
    init with a unique `merchant_reference` (≤ 20 chars) and an
    `Idempotency-Key`; **201** `{ payment, application }` with
    `payment.checkoutUrl` (browser redirect target). A provider outage leaves
    the attempt pending (**502**) so a retry resumes the SAME attempt with the
    same idempotency key.
  - HTTP: `POST /api/payments/:paymentId/verify` — **student only** (owner);
    asks Chapa `GET /v2/payments/{ref}/verify` for the **authoritative**
    status and applies it — browser return parameters are never trusted.
    `SUCCESS` → payment `confirmed`, status → `registered`, history action
    `payment_confirmed`, publishes `payment.confirmed`; `FAILED`/`CANCELLED`
    → payment `failed`/`cancelled`, status → `approved` (retry allowed),
    history action `payment_failed`; `PENDING`/`AUTH_NEEDED` leave the
    attempt open (`changed: false`); duplicate verification of a final
    payment is idempotent (**200**, `changed: false`); a local/provider
    conflict → **409** (manual review); provider unreachable → **502**
    (retryable); **200** `{ payment, application, providerStatus, changed }`
  - HTTP: `POST /api/webhooks/chapa` — Chapa's callback; **no JWT** —
    authenticated by `x-chapa-signature` (HMAC-SHA256 of the RAW body with
    `CHAPA_WEBHOOK_SECRET`, constant-time compare before parsing; 401 on
    missing/invalid). The payload is only a hint: every event re-verifies
    with the Chapa API before any state change (out-of-order/duplicate
    events therefore change nothing). Test Mode only (`mode: "live"` → 403);
    retryable conditions → **503** so Chapa retries; **200**
    `{ status: processed | acknowledged | ignored }`
  - HTTP: `GET /api/applications/:applicationId/payments` — **200**
    `{ payments: [...], fee: { amount, currency } }` (SafePayment DTOs with
    `checkoutUrl` while pending, oldest first); `authenticate` only:
    the owning student may list their own application's payments (404
    otherwise), any registrar may list an existing application's payments
    (404 when the application is missing)
- **Required interface** `-O`
  - `o-Auth`: `authenticate`, `requireRole("student")` on both POSTs;
    `authenticate` only on the GET
  - `o-Applications`: `changeStatus`, `getById`, `assertOwnership`
    (approved-only gate and ownership checks live at this boundary)
  - `core/EventBus`: `publishAck()` for `payment.confirmed` (delivered through
    the transactional outbox, §4.1)
  - **Chapa Test Mode API** (the only outbound HTTP in the system):
    `POST /v2/payments/hosted` + `GET /v2/payments/{ref}/verify` behind
    `components/payments/chapa.ts`; credentials read lazily from the
    environment (`CHAPA_PRIVATE_KEY`, `CHAPA_WEBHOOK_SECRET`) so the backend
    starts without them; `CHAPA_LIVE_…` keys rejected; fixed server-side
    amounts, unique references + idempotency keys, zero real money

### 6. Notification Component (reusable)
- **Provided interface** `o-Notification`
  - Internal port: `notify({ userId, type, message, applicationId?, dedupKey })`
  - HTTP: `GET /api/notifications` — the caller's notifications, newest first
  - HTTP: `GET /api/notifications/unread-count` — the caller's unread count
  - HTTP: `POST /api/notifications/:id/read` — mark one of the caller's
    notifications read (404 when missing **or** owned by someone else —
    existence of foreign rows is never revealed; idempotent on re-read)
- **Required interface** `-O`
  - `core/EventBus`: `subscribe()` to `application.submitted`,
    `application.resubmitted`, `review.decided`, `payment.confirmed` (§4.1); each
    handler calls `notify()` to create notification records
  - `o-Auth`: `authenticate` middleware (HTTP) plus the
    `getUserIdsByRole('registrar')` port — injected once in `app.ts`
    (composition root); Notification never imports the Auth repository nor
    queries the `users` table
  - Notification persistence: `notifications` table via own repository;
    `submitted`/`resubmitted` fan-out persists the complete recipient batch
    in ONE transaction, and every row carries a unique `dedup_key`
    (INSERT … ON CONFLICT DO NOTHING) so at-least-once redelivery of
    `payment.confirmed` cannot create duplicate notifications
  - No outbound channels (email/SMS) — in-app records only; no external services

### 7. Report Management Component (reusable)
- **Provided interface** `o-Reports`
  - HTTP: `GET /api/reports/applications.xlsx?status=&fromDate=&toDate=` —
    Excel export of application statuses (ExcelJS); filters by status and/or date range.
    The workbook contains exactly the seven `ApplicationRow` fields (`ID`,
    `Student ID`, `Program Name`, `Status`, `Submitted At`, `Created At`,
    `Updated At`) — never student names/emails (Reports does not read Auth's
    `users` table); fixed filename `applications-report.xlsx`
  - HTTP: `GET /api/reports/summary?status=&fromDate=&toDate=` — counts by status
    (same filters); response `{ total, byStatus }` where `byStatus` **always
    contains all seven persistent statuses (zero counts included)** and
    `total` equals the sum of those seven counts
  - Scope: **no pagination and no charts** (deliberate decision — one full
    filtered export plus one aggregate)
- **Required interface** `-O`
  - `o-Auth`: `verifyToken`, `requireRole("registrar")`
  - `o-Applications`: `getReportRows(filters)` — **read-only port; Report Management
    never queries the `applications` table directly** (one-way dependency:
    Reports → Applications). Applications owns ALL filter validation and
    date-range semantics (status enum, date format, `fromDate <= toDate`,
    date-only → full UTC day); Reports only parses the query at transport
    level and forwards the raw values

## 3. Ball-and-socket component diagram

**Deliverable:** an actual UML component diagram file created with a UML tool
(draw.io/diagrams.net or PlantUML), committed under `docs/` as
`docs/uml-component-diagram.png` (+ source) — scheduled in the implementation plan.
The ASCII sketch below is a **planning aid only and is not the final deliverable**
(`o-` = provided ball, `-O` = required socket):

```
 [Frontend SPA]
      |  HTTP + JSON (OpenAPI contract)
      v
 [Backend API / Express router]
      |
      |   +----------------------------------------------+
      |   |  core/EventBus  publish() / subscribe()      |   <-- shared infrastructure
      |   |  (NOT a business component)                  |       (dashed lines in the
      |   +---^--------------^--------------^-----------+        formal diagram)
      |       |              |              |
      v       |              |              |
  o-Auth-O    |              |              |
  (users)     |              |              |
      ^       |              |              |
      |  o-Applications-o    |              |
      |    ^    ^    ^  \    |              |
      |    |    |    |   \   |              |
      |    |    |    |    \  |              |
      |  o-Documents-o |   o-Reports-O      |
      |    (sockets    |   (uses            |
      |     into       |    getReportRows)  |
      |  Applications) |                    |
      |    o-Review-O--+   o-Payments-O-----+
      |                 \       |
      |                  \      |
      |                   o-Notification-o- (reusable subscriber)
      |
      \___________________ PostgreSQL ______________________/
```

Dependency summary (sockets → balls): Documents → Applications; Review →
Applications + EventBus(publish); Payments → Applications + EventBus(publish);
Applications → Auth + EventBus(publish); Notification → EventBus(subscribe);
Reports → Applications(read port) + Auth; Auth → users table.
Notification and Reports are balls consumed by the flows above (reusability).

## 4. Communication between components

| From → To | Mechanism |
|-----------|-----------|
| Frontend → Backend | HTTP/REST, JSON, JWT in `Authorization` header; contract: `docs/openapi.yaml` |
| Any component → Auth | Direct call to `verifyToken` / `requireRole` ports (Express middleware) |
| Applications / Review / Payment → Notification | `core/EventBus.publish(event)` per §4.1; Notification's `core/EventBus.subscribe(handler)` creates the notification records |
| Review / Payment → Applications | Direct call to `changeStatus` port |
| Documents → Applications | Direct call to `assertOwnership` port (one-way; Applications never calls Documents) |
| Reports → Applications | Direct call to `getReportRows(filters)` read port (no direct SQL on `applications`) |
| All components → PostgreSQL | One database; each component owns its tables and accesses them only through its own repository (no cross-component joins in code) |

### EventBus (shared infrastructure)

```ts
// backend/src/core/eventBus.ts — infrastructure, not a business component
interface EventBus {
  publish<E extends keyof EventMap>(event: E, payload: EventMap[E]): void;
  subscribe<E extends keyof EventMap>(event: E, handler: (payload: EventMap[E]) => void): void;
}
```

- Publishers: Application Management, Review Workflow, Payment Adapter.
- Subscribers: Notification (business); tests may subscribe as observers.
- Dispatch is synchronous in-process (simplest reliable option for a modular
  monolith); handler failures are logged and never block the originating request.

### 4.1 Notification event contracts

Typed payloads in `EventMap` (`backend/src/core/eventBus.ts`). Each event maps to
one or more notification records via `notify({ userId, type, message, applicationId })`.

| Event | Published by | Payload | Notification(s) produced |
|-------|-------------|---------|--------------------------|
| `application.submitted` | Application Management | `{ applicationId, userId, submittedAt }` | to student: "Application submitted for review"; to registrar: "New application awaiting review" |
| `application.resubmitted` | Application Management | `{ applicationId, userId, resubmittedAt }` | to student: "Application resubmitted"; to registrar: "Adjusted application resubmitted" |
| `review.decided` | Review Workflow | `{ applicationId, userId, decision: "approve"\|"reject"\|"return", comment, decidedBy, decidedAt }` | to student: decision-specific message incl. registrar comment |
| `payment.confirmed` | Payment Adapter | `{ applicationId, userId, paymentId, amount, txId, confirmedAt }` | to student: "Payment confirmed — registration complete" |

Contract rules: `application.resubmitted` is preserved exactly as specified even
though `resubmitted` is not a status. Unknown events are ignored by Notification;
notification failures never roll back the business transaction.

**Deduplication keys** (stable across redelivery; enforced by the unique
`notifications.dedup_key` column, migration 004):

| Notification row | `dedup_key` |
|---|---|
| submitted → student | `application.submitted:<applicationId>:student` |
| submitted → each registrar | `application.submitted:<applicationId>:registrar:<registrarId>` |
| resubmitted → student | `application.resubmitted:<applicationId>:student` |
| resubmitted → each registrar | `application.resubmitted:<applicationId>:registrar:<registrarId>` |
| decided → student | `review.decided:<applicationId>:<decision>:<decidedAt>` |
| payment → student | `payment.confirmed:<paymentId>` |

**Delivery guarantees:** `payment.confirmed` is delivered on the awaited
outbox path — the handler persists before `publishAck()` acks, and the
dispatcher retries failures with backoff (at-least-once). The other three
events are fire-and-forget: handler failures are logged by the EventBus,
never block the originating business operation, and are **not**
automatically retried.

## 5. Composition style

**Modular monolith** — one Express application, seven TypeScript modules:

```
backend/src/components/
  auth/            index.ts (public API)  routes.ts  service.ts  repository.ts
  applications/    ...
  documents/       ...
  review/          ...
  payments/        ...
  notifications/   ...
  reports/         ...
backend/src/core/  db.ts  eventBus.ts  config.ts  errors.ts  middleware/
backend/scripts/   seed-registrar.ts
```

Rules:
- Each component exposes a single `index.ts`; other components import **only** from
  that file (this is the provided interface).
- Required interfaces appear as constructor/function parameters (ports), wired once
  in `backend/src/app.ts` (manual dependency injection — no framework).
- **Dependency direction (no cycles):** Documents → Applications; Review →
  Applications; Payment → Applications; Reports → Applications;
  Notification → Auth (`getUserIdsByRole` port, injected in `app.ts`);
  everyone → Auth (via middleware) and EventBus (publish or subscribe).
  Application Management never imports Documents, Review, Payment, Notification
  or Reports.

## 6. Integration pattern

- **Client/server:** API-first — `docs/openapi.yaml` is written before/with each
  endpoint and validated by contract tests (Supertest + response schema checks).
- **Event-driven:** `EventBus.publish` / `EventBus.subscribe` implementing the §4.1
  event contracts for event-triggered notifications.
- **Shared database:** single PostgreSQL instance; each component owns its tables and
  accesses them only through its own repository; cross-component reads go through
  ports (e.g., `getReportRows`), not raw SQL.

## 7. Reused third-party components (justification)

| Library | Responsibility in this system | Why selected |
|---------|------------------------------|--------------|
| **ExcelJS** | Report Management builds rows from `getReportRows()` and streams an `.xlsx` workbook (`GET /api/reports/applications.xlsx`). | Mature, pure-JavaScript, in-process spreadsheet generation — no external service or paid API. Reusing it avoids hand-writing the Office Open XML format. |
| **Multer** | Document Management parses `multipart/form-data`, enforces the 5 MB size limit before files touch disk; a file-filter callback enforces the PDF/JPG/PNG allowlist. | De-facto standard for Express uploads, small API surface, actively maintained. Reusing it avoids error-prone hand-rolled multipart parsing while satisfying upload-validation rules. |

Supporting reuse (also open-source, no paid services): bcrypt and jsonwebtoken
(correct crypto), Jest and Supertest (test tooling).

## 8. Deployment decision: modular monolith and packaging

The assignment requires **a separate Docker image for each deployable component**.

- **Deployable components (3)** → **3 Docker images**:
  | Deployable | Image | Contents |
  |------------|-------|----------|
  | Frontend | `scd-frontend` | Vite production build served by nginx |
  | Backend | `scd-backend` | Node.js Express API containing all seven logical components |
  | Database | `postgres:16-alpine` | PostgreSQL with init SQL |
- **Logical components (7)** → code modules inside `scd-backend`. They are **not**
  containers and are **not claimed to be independently deployable**. Splitting them
  into seven services would add network failure modes, deployment overhead and
  complexity with no benefit to the assignment — the assignment asks for clearly
  separated components with interfaces, which §2 and §5 provide at code level.
- `docker-compose.yml` runs all three containers, injects secrets via environment
  variables, proxies `/api` from nginx to the backend, and persists DB data in a
  named volume.

**Known risk:** the lecturer may interpret "separate Docker image for each
deployable component" more strictly — for example, expecting one image per logical
component. Our interpretation (deployable = frontend, backend, database) follows the
modular-monolith architecture decision stated in the assignment's technology
choices; the distinction is documented here and in the README so the interpretation
is explicit. We do not claim the seven modules are independently deployable; if a
stricter reading is required by the grader, that is a marking risk recorded in the
implementation plan's risk list, not something the current design asserts.

## 9. Security and data rules

- Passwords: bcrypt hashes only; JWT secret, DB credentials and seed-registrar
  credentials live in env vars.
- **Registrar bootstrap:** `npm run seed:registrar` runs
  `backend/scripts/seed-registrar.ts`, which reads `SEED_REGISTRAR_EMAIL` and
  `SEED_REGISTRAR_PASSWORD` from the environment, refuses to run if either is
  missing, bcrypt-hashes the password and creates the registrar (idempotent by
  email). No password is ever hardcoded. API registration creates students only.
- Two roles: `student` (own data only), `registrar` (all data + review + reports).
- Uploads: PDF/JPG/PNG, ≤ 5 MB, stored outside the web root, served only after
  ownership/role check.
- Payments: Chapa Test Mode only; server-configured fee, unique references
  and idempotency keys; every state change backed by a Chapa API
  verification (or its webhook re-verification); only `approved`
  applications can initiate payment.

## 10. Testing strategy

### Unit tests (per logical component)
Each component's service logic will be tested in isolation with its required-interface
ports and the EventBus mocked (Jest):

| Component | Unit-tested behaviour |
|-----------|----------------------|
| Auth | bcrypt hash/verify, JWT issue/verify/expiry, role checks |
| Applications | full state-machine transition table (legal + illegal transitions, no `resubmitted` status), ownership rules, `getReportRows` filters (status, date range) |
| Documents | file filter rejects wrong type (> allowlist) and oversize files |
| Review | decision → status mapping; only `submitted` may be reviewed; invalid decision rejected |
| Payments | approved-only gate; hosted-init (fee, references, resume vs 409, provider outage → pending/502); verify applies SUCCESS/FAILED/CANCELLED and leaves PENDING/AUTH_NEEDED open; idempotent duplicate verification; amount/currency mismatch → 409; webhook HMAC signature (valid/invalid/missing, live-mode 403, raw-body handling); configuration gate → 503 without credentials |
| Notifications | each §4.1 event payload → correct notification record (via `subscribe`); duplicate `payment.confirmed` delivery → one row; recipient/ownership isolation; mark-as-read 404 for foreign ids; atomic fan-out batch |
| Reports | filter combinations passed to `getReportRows` (incl. date-only expansion and 400s owned by the port); summary invariants (all seven statuses present with zeros, `total` = sum); workbook row construction (exactly the seven `ApplicationRow` fields, header-only on empty input); registrar-only gate (401/403/200) |

### Integration / contract test (required, at least one)
`backend/integration/review-payment-flow.test.ts` — one Supertest suite
against the running Express app + real PostgreSQL covering **review and
payment workflow end-to-end** (Task 10, four journeys):

1. Journey A: submit → registrar **approve** → initiate payment (→
   `payment_pending`, history action `payment_initiated`) → Chapa verify
   `SUCCESS` (→ `registered`, history action `payment_confirmed`; both payment
   transitions recorded with the student as actor) — payment records, the
   complete five-row history and all four §4.1 notifications asserted.
2. Journey B: **reject** → final `rejected`; subsequent submit / resubmit /
   review / payment attempts all **409** with no status, history or payment
   side effects.
3. Journey C: **return** → `needs_adjustment` → student edits → **resubmit**
   → current status `submitted` with a `resubmit` history row (not a
   `resubmitted` status); student and registrar both receive the
   resubmission notifications.
4. Journey D: payment on a `draft` or `submitted` application → **409**,
   zero payment rows, history unchanged.
5. Key asserted responses validated against `docs/openapi.yaml`
   (contract-test aspect; the spec's own integrity — all 23 operations and
   every schema compiling — is covered by `backend/tests/openapi.contract.test.ts`
   in the ordinary suite).

Run: `npm run test:integration --prefix backend` (needs the local PostgreSQL
container; `npm test` stays database-free). **Planned:** the GitHub Actions workflow runs
typecheck + tests **on every push and on every pull request** (nothing is
implemented yet at documentation time).
