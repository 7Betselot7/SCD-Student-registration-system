# Task 10 — Integration / Contract Test + OpenAPI Contract

**Branch:** `task/10-integration-contract-test` (base: `e47a416`)
**Date:** 2026-12-20
**Scope:** Machine-readable API contract (`docs/openapi.yaml`, OpenAPI 3.1.0),
shared contract-validation helper, ordinary-suite contract-integrity test, and
the real-PostgreSQL review/payment journey suite
(`backend/integration/review-payment-flow.test.ts`), plus documentation
corrections. Excludes frontend (Task 11), Docker (Task 12), the UML diagram
(Task 13) and CI (Task 14).

## 1. OpenAPI contract and validation approach

### The contract — `docs/openapi.yaml`

- **OpenAPI 3.1.0** (JSON Schema 2020-12 dialect) covering **all 23
  implemented HTTP operations**: health (1), auth (3), applications (7),
  documents (3), review (1), payments (3), notifications (3), reports (2).
- **33 component schemas**: `Error`, `Role`, `ApplicationStatus` (exactly the
  seven persistent statuses — no `resubmitted`), `NullableApplicationStatus`,
  `PaymentStatus` (`pending | confirmed | failed | cancelled`), the DTOs
  (`SafeUser`, `Application`, `StatusHistoryEntry`, `SafeDocument`,
  `SafePayment`, `SafeNotification`, `SummaryReport`, `HealthOk`,
  `HealthDegraded`), request bodies (`RegisterRequest`, `LoginRequest`,
  `CreateApplicationRequest`, `UpdateApplicationRequest`, `ReviewRequest`,
  `MockResultRequest`, `UploadRequest`) and response envelopes.
- Payment paths match the implemented routes exactly (verified against
  `backend/src/components/payments/routes.ts`):
  `POST /api/applications/{applicationId}/payments` (201, body ignored),
  `POST /api/payments/{paymentId}/mock-result` (200, body `{ outcome }`),
  `GET /api/applications/{applicationId}/payments` (200 `{ payments }`).
- `security: bearerAuth` on every operation except `GET /api/health`,
  `POST /api/auth/register` and `POST /api/auth/login`.
- Shared error responses are written once as YAML anchors
  (`&BadRequest` …) under `components.responses`; js-yaml expands aliases at
  load time, so no response-object resolution is needed.

### Validation — `backend/integration/openapi-contract.ts`

- Parses the spec with **js-yaml 5.6.1** (bundles its own TypeScript
  declarations — `@types/js-yaml` deliberately not installed).
- Validates JSON bodies with **Ajv 8** using **`Ajv2020`** + **`ajv-formats`**
  (`strict: false`, `allErrors: true`), matching the OpenAPI 3.1 schema
  dialect.
- **Native `$ref` resolution:** every compiled schema is wrapped as
  `{ $id, components: <spec components>, …schema }`, so
  `$ref: '#/components/schemas/…'` resolves through Ajv's own JSON-Pointer
  lookup against the compiled root — no custom recursive resolver.
- Public API: `loadSpec`, `getOperation`, `hasOperation`, `listOperations`,
  `compileResponseSchema`, `validateJsonResponse` (throws with Ajv's error
  list on violation), `listJsonResponseEntries`, `compileComponentSchema`,
  `listComponentSchemaNames`. Validators are memoized per run.
- The helper is shared by both suites: the ordinary integrity test and the
  integration journeys (the latter calls `validateJsonResponse` on live
  responses).

### Spec-integrity test — `backend/tests/openapi.contract.test.ts`

Ordinary suite (no HTTP, no database), 7 tests:

1. spec parses and declares `openapi: 3.1.0`;
2. declares **exactly** the 23 implemented operations (method + path set
   compared against a hard-coded list mirroring the mounted routers);
3. every documented JSON response schema compiles under Ajv 2020-12
   (≥ 40 entries);
4. every `components.schemas` entry compiles (≥ 20 entries);
5. `ApplicationStatus` enum is exactly the seven persistent statuses;
6. `PaymentStatus` enum is exactly the four mock-lifecycle statuses;
7. only health/register/login are public — every other operation declares
   `bearerAuth`.

## 2. Integration journeys — `backend/integration/review-payment-flow.test.ts`

Real Express app (`createApp()`), real PostgreSQL, real JWT logins, real
EventBus subscriptions, real Notification handlers — no mocks. Unique
synthetic data per run (`runId`), registrar inserted directly with a
synthetic bcrypt hash (the API only creates students), student created
through the API. Cleanup in `afterAll` is FK-safe and partial-failure-safe:
unsubscribe → `notifications` (by application id, then by user id) →
`payments` (outbox/recovery issues cascade) → `applications` (history
cascades) → `users` → `closePool()`. Every SQL assertion is scoped to this
run's application/user ids so parallel suites sharing the database are
unaffected.

| Journey | Flow | Key assertions |
|---|---|---|
| **A** | submit → approve → initiate → mock `success` → `registered` | contract validation of register/login/me/submit/review/initiate/list/mock-result/history/notifications/unread-count; payment row `pending → confirmed` with `MOCK-TX-…`, configured fee/currency, `confirmedAt`; **exactly 5** history rows — actions `[create, submit, approve, payment_initiated, payment_confirmed]`, actors `[student, student, registrar, student, student]`; exactly **1** `payment.confirmed` event (applicationId-filtered); submission notifications (student **and** registrar), the review-decision notification and the payment-confirmation notification, each with exact messages and dedup keys — the resubmission notification is asserted in Journey C, so all four §4.1 event types are covered collectively across the suite |
| **B** | reject → final | submit / resubmit / review / payment all **409** (Error schema validated); status stays `rejected`; history stays 3 rows (`create, submit, reject`); 0 payment rows |
| **C** | return → edit → resubmit | status `submitted` (never `resubmitted`); history `[create, submit, return, resubmit]` with student actor on `resubmit`; student **and** registrar receive the resubmission fan-out with exact messages; return-decision message asserted |
| **D** | payment on draft and on submitted | both **409** with `/Only approved applications/`; **0** payment rows; history byte-identical to the pre-attempt snapshot; status unchanged |

## 3. Verification results (actually executed)

| Check | Command | Result |
|---|---|---|
| New suite, standalone | `npm run test:integration -- review-payment-flow` | **1 suite, 4/4 tests passed** (first run — no fixes needed) |
| Full integration suite | `npm run test:integration` | **6 suites, 31/31 tests passed** (before: 5 suites / 27 tests → +1 suite, +4 tests) |
| Full ordinary suite | `npm test` | **21 suites, 523/523 tests passed** (before: 20 / 516 → +1 suite, +7 tests) |
| Typecheck | `npm run typecheck` | clean, 0 errors |
| Production build | `npm run build` | succeeded (`tsconfig.build.json`) |
| Migrations | file listing + `SELECT version FROM schema_migrations` | files `001`–`004` unchanged; table contains exactly those four |
| Cleanup audit | `psql` counts for `ITest Flow%` applications/history and `itest-flow-%` users | **0 / 0** leftover rows |
| Whitespace check | `git diff --check` | no errors |

Two new test files were added — **no existing tests or production
application code were modified**:

- `backend/tests/openapi.contract.test.ts` — 7 ordinary-suite tests;
- `backend/integration/review-payment-flow.test.ts` — 4 PostgreSQL
  integration tests.

Package dependencies were only extended by the three approved devDependencies
(`js-yaml`, `ajv`, `ajv-formats`); no migrations were modified. No commit or
push was made.

## 4. Documentation corrections made with this task

- **`docs/ARCHITECTURE.md`**
  - §2.5 replaced the three outdated sketch endpoints
    (`POST /api/payments`, `POST /api/payments/:id/confirm`,
    `GET /api/payments/:id`) with the implemented routes, request/response
    shapes, status codes and student-only POST / owner-or-registrar GET
    authorization; required interface now lists `assertOwnership` and the
    correct `authenticate`/`requireRole("student")` middleware; EventBus
    port corrected to `publishAck()` via the outbox.
  - State-machine table: payment rows now carry the real history actions
    (`payment_initiated`, `payment_confirmed`, `payment_failed`) and the
    recorded actor (student, via the payment adapter).
  - Workflow rules and §2.2: history action corrected from `resubmitted` to
    `resubmit` (`application.resubmitted` remains the event name).
  - §10: integration test path corrected to
    `backend/integration/review-payment-flow.test.ts`; steps rewritten to
    the four actual journeys; run command corrected to
    `npm run test:integration` (`npm test` stays database-free).
- **`docs/IMPLEMENTATION_PLAN.md`** — Task 4 deferral closed (contract now
  exists, 23 operations / 33 schemas, validation stack recorded); Task 10
  status recorded with the actual test results and `resubmit` wording fixed.
- **`README.md`** — test counts updated (21/523 ordinary, 6/31 integration),
  OpenAPI removed from remaining work, new **Payments (Task 7)** section
  documenting the three actual endpoints and history actions.

## 5. Files changed by this task

| File | Change |
|---|---|
| `docs/openapi.yaml` | **new** — OpenAPI 3.1.0 contract, 23 operations, 33 schemas |
| `backend/integration/openapi-contract.ts` | **new** — shared Ajv/js-yaml validation helper |
| `backend/tests/openapi.contract.test.ts` | **new** — 7 spec-integrity tests (ordinary suite) |
| `backend/integration/review-payment-flow.test.ts` | **new** — 4 real-PostgreSQL journeys with contract checks |
| `backend/package.json` / `backend/package-lock.json` | devDependencies: `js-yaml@^5.6.1`, `ajv@^8.20.0`, `ajv-formats@^3.0.1` |
| `docs/ARCHITECTURE.md` | §1 state-machine actions, §2.2, §2.5, §10 corrections |
| `docs/IMPLEMENTATION_PLAN.md` | Task 4 closed, Task 10 completion recorded |
| `README.md` | test counts, Payments section, Status section |
| `docs/reports/TASK-10-INTEGRATION-CONTRACT.md` | **new** — this report |

## 6. Remaining limitations

- **Shallow schemas:** request/response schemas describe shape and required
  fields, not deep semantic rules (e.g. the 72-byte password ceiling, date
  format/range semantics owned by the `getReportRows` port).
- **Binary responses** (`GET /api/documents/:id/download`,
  `GET /api/reports/applications.xlsx`) are documented by media type only —
  no schema is (or can usefully be) applied; only JSON bodies are validated.
- **Coverage:** the journeys validate the key responses of the review +
  payment workflows, not every one of the 23 operations against live traffic
  (per the approved "contract-test depth" simplification); spec integrity for
  the full operation set is enforced by the ordinary suite instead.
- **No CI yet:** the GitHub Actions workflow (Task 14) has not been created,
  so these suites run only locally for now.
- **Not committed:** branch `task/10-integration-contract-test` carries the
  work uncommitted (per instruction); PR + Trello steps remain pending.
