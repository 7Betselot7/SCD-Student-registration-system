# Task 7 — Payment Adapter Component

**Branch:** `task/07-payment-adapter` (base: `bb73c07`)
**Date:** 2026-12-17
**Scope:** mock Payment Adapter only — no Notification, Report Management,
OpenAPI, frontend, or real payment provider. Includes the approved Task 7
**reliability design**: crash recovery for payment/application pairs and a
durable transactional outbox for `payment.confirmed`.

## 1. Component responsibilities and interfaces

**Responsibilities** (owner of the `payments` table):
- Initiate a registration-fee payment for an `approved` application.
- Accept a simulated gateway result (success / failure / cancel).
- List payment history per application.
- Queue `payment.confirmed` in the transactional outbox in the same DB
  transaction as the payment write, and deliver it **at-least-once** only
  after the application transition has succeeded (duplicate delivery is
  possible; consumers must be idempotent).

**Provided interface** (`backend/src/components/payments/index.ts`):

| Interface | Kind | Contract |
|---|---|---|
| `paymentsRouter` | HTTP | see §2 |
| `initiate(applicationId, studentId)` | internal port | 404 not-owned/missing, 409 not-approved or duplicate pending, 201 result |
| `mockResult(paymentId, outcome, studentId)` | internal port | 400/404/409 as below; applies outcome, publishes event on success |
| `list(applicationId, userId, role)` | internal port | student: own only (404 else); registrar: any existing application (404 if missing) |

**Required interfaces (sockets):**
- **Authentication** — `authenticate`, `requireRole` (HTTP middleware in routes).
- **Application Management** — `assertOwnership`, `getById`, `changeStatus`.
  All application status/history writes go through `changeStatus`; this
  component never writes `applications` or `application_status_history`.
- **core/EventBus** — `publish('payment.confirmed', …)` using the existing
  `EventMap` contract (unchanged — no event type was added or modified).

## 2. Endpoint contracts (actual)

### `POST /api/applications/:applicationId/payments` — initiate (student, owner)
- `201` → `{ payment: SafePayment, application: ApplicationRow }`
  - payment: `pending`, server-generated `txId` (`MOCK-TX-<uuid>`),
    configured synthetic amount/currency; application → `payment_pending`.
- `400` invalid application id · `401` no token · `403` registrar ·
  `404` missing or not owned · `409` application not `approved` (message
  includes current status) or a pending payment already exists.
- Request body is ignored (mass-assignment protection: amount, currency,
  status, tx ids, student_id can never be client-supplied).

### `POST /api/payments/:paymentId/mock-result` — simulated gateway callback (student, owner)
- Body: `{ "outcome": "success" | "failure" | "cancel" }`.
- `200` → `{ payment, application }`:
  - **success** → payment `confirmed` (+`confirmed_at`), application
    `payment_pending → registered`, publishes `payment.confirmed`.
  - **failure** → payment `failed`, application `payment_pending → approved`
    (retry allowed), no event.
  - **cancel** → payment `cancelled`, application `payment_pending → approved`,
    no event.
- `400` invalid/missing outcome or id · `401`/`403` · `404` missing payment or
  not the owner · `409` payment no longer pending (duplicate/conflicting
  confirmation — no second transition, no second event).
- **This endpoint simulates a gateway callback for the sandbox. It does not
  contact any external service and never processes real money.**

### `GET /api/applications/:applicationId/payments` — payment history
- `200` → `{ payments: SafePayment[] }` (oldest first).
- Student: only their own application's records (`404` otherwise).
- Registrar: records for any existing application (`404` if missing).
- `SafePayment = { id, applicationId, amount, currency, status, txId,
  createdAt, confirmedAt }` — no secrets, config, or raw DB internals.

## 3. Payment state lifecycle

```
                 ┌── success ──▶ confirmed   (+ application → registered, event)
pending ─────────┼── failure ──▶ failed      (+ application → approved, no event)
   │             └── cancel ───▶ cancelled   (+ application → approved, no event)
   │
   └── at most ONE pending row per application (partial unique index
       uq_payments_one_pending, migration 002). failed/cancelled rows do not
       block a retry: a new pending row may be initiated from `approved`.
```

Application side (transition table, owned by Application Management):
`approved → payment_pending` (action `payment_initiated`),
`payment_pending → registered` (`payment_confirmed`),
`payment_pending → approved` (`payment_failed` — used for both failure and
cancel outcomes; the payments row itself records `cancelled`).

## 4. Amount and currency

The `payments` table requires `amount`/`currency`. They come **only** from
server configuration (`config.paymentFeeAmount` / `config.paymentFeeCurrency`):

- Defaults: **5000 ETB — a clearly synthetic local demonstration fee, not a
  real university fee** (labelled as such in code comments).
- Overridable via `PAYMENT_FEE_AMOUNT` / `PAYMENT_FEE_CURRENCY` (env only);
  invalid values fail fast at startup. Amount is validated to ≤ 2 decimals
  and < 1e8 so `NUMERIC(10,2)` and the JS number used in the event stay exact.
- Client-supplied amount/currency are ignored (verified live: forged
  `amount: 999999, currency: USD` still produced `5000.00 ETB`).

## 5. Transaction consistency decisions and limitations

**There is no cross-component transaction.** `payments` (Payment Adapter) and
`applications`/`application_status_history` (Application Management) have
separate table owners, and the component ports expose no shared transaction.
Writing SQL across both tables from one component would violate the
architecture, so the design is: **payment row first → application transition
via the `changeStatus` port → event last**, with explicit compensation:

| Partial failure | Behavior |
|---|---|
| Payment INSERT succeeds, `changeStatus` fails (initiate) | The fresh row is conditionally marked `failed` (`WHERE status='pending'`), restoring retryability; original error is rethrown. |
| Application transition fails (mock-result) | Payment row is conditionally reverted `confirmed/failed/cancelled → pending`; original error rethrown; client can retry. |
| Compensation itself fails (database died mid-request) | Logged, never masks the original error. Self-heal: the next initiation, after observing `approved` via the port, fails pending rows older than `STALE_PENDING_MINUTES` (5) before inserting — so the system recovers automatically. |
| Concurrent initiation | Partial unique index `uq_payments_one_pending` (migration 002): loser gets SQLSTATE 23505 → HTTP 409; exactly one pending row and one `payment_initiated` history row. |
| Concurrent confirmation | Conditional `UPDATE … WHERE id AND status='pending'`: loser gets null → 409 before any application write; exactly one transition and one queued outbox row (its delivery is at-least-once — see §5A). |

**Limitations (no false atomicity claimed):**
- Between the payment write and the application transition there is a brief
  window where the two tables disagree; it is closed by compensation, the
  5-minute self-heal, or the recovery sweep (§5A), so no crash leaves the
  pair inconsistent indefinitely.
- Cancel and failure share the `payment_failed` history action (single
  transition-table entry for `payment_pending → approved`); the payment row
  distinguishes them (`cancelled` vs `failed`).

## 5A. Crash recovery and event delivery (approved reliability design)

**Problem:** a process crash between the payment write and the application
transition, or between the two writes and the event publish, previously left
the pair inconsistent or silently lost `payment.confirmed`.

**Design (implemented):**

1. **Fenced operation lease.** Migration 003 adds `recovery_token`,
   `recovery_lease_until` and `app_synced_at` to `payments`. Every mutating
   operation (finalize, compensate, fail, sync) runs under a 30-second lease
   claimed with a random fencing token; every write is conditional on that
   token (`WHERE recovery_token = $token`). A crashed worker's lease expires
   and a new worker reclaims it with a **new** token — the stale worker can
   no longer write (verified by integration test). `claimPendingOperation`
   claims pending rows; `claimRecoveryOperation` claims finalized-but-unsynced
   rows.
2. **Crash-recovery sweep with classified errors.** `recoverPayments()`
   (recovery.ts) finds finalized payments with `app_synced_at IS NULL`,
   claims each under a lease, and finishes the interrupted application
   transition through the Application Management `changeStatus` port:
   `confirmed → registered`, `failed/cancelled → approved`. Failures are
   classified before anything permanent is written:
   - **Genuine 404** from `getById` (an `AppError` with `statusCode === 404`)
     → recorded in `payment_recovery_issues` as `missing` (never discarded).
   - **Unexpected application status** (first read or after a failed
     `changeStatus`) → recorded as a recovery issue for inspection.
   - **Temporary errors** (database outage, connection failure, or a
     `changeStatus` failure whose re-read still shows `payment_pending`) →
     logged with a `(will retry)` marker, the lease is released, and a later
     sweep retries. **No issue row is created** — an outage must not become
     a permanent record.
   After `changeStatus` fails the application is always re-read first:
   target reached → mark synchronized; still `payment_pending` → retry later;
   unexpected status → issue; genuine 404 → `missing` issue; transient
     re-read failure → log and retry later. Non-recoverable claim failures
   are logged and skipped; the sweep never throws. Lazy recovery also runs
   when the API observes the stuck state: a mock-result 409 on an unsynced
   payment and an initiate on an application stuck in `payment_pending` both
   heal first, then proceed.
   **Issue writes are fenced:** `markRecoveryIssue()` takes the worker's
   active recovery token and uses a conditional `INSERT … SELECT` against
   `payments` (`app_synced_at IS NULL AND recovery_token = $token`), so a
   stale worker whose lease was reclaimed — or a payment another worker has
   already synchronized — cannot create an issue row (returns `false`).
3. **Transactional outbox.** Migration 003 adds `payment_outbox`
   (`payment_id` UNIQUE → `payments` ON DELETE CASCADE). The payment
   finalize to `confirmed` **and** the `payment.confirmed` outbox INSERT run
   in the **same database transaction** as each other (both inside the
   payments component — no cross-component SQL). The event therefore cannot
   be lost with the payment write.
4. **At-least-once dispatcher.** `dispatchOutbox()` selects rows where the
   application is synced, the row is undelivered, due, and its delivery
   lease is free; claims each (attempts++, 30s lease), publishes via
   `eventBus.publishAck()`, and marks the row `delivered_at` **only if
   `subscribed > 0 && acked === subscribed`**. Otherwise it schedules a
   retry with exponential backoff (5s doubling, cap 300s) and records
   `last_error`. A crash after publish but before the delivered flag simply
   redelivers — **at-least-once, never claimed as exactly-once** (consumers
   must be idempotent; Notification's dedup key `payment.confirmed:
   <paymentId>` is documented for Task 8, not implemented here).
5. **Startup + periodic sweep.** `src/index.ts` runs one sweep **before**
   `listen()` and a 60s `unref()`ed interval afterwards.
6. **Migration 003 runs exactly once.** The migration runner
   (`backend/scripts/migrate.ts`) records every applied file in
   `schema_migrations` and skips already-recorded ones — verified on
   `scd-db`: rows `001`, `002`, `003` present, so 003 is executed once and
   never re-applied. Its legacy backfill (`UPDATE payments SET
   app_synced_at = now() WHERE status <> 'pending' AND app_synced_at IS
   NULL`) lives **only inside the migration file**; no runtime code contains
   that statement — the sole runtime writer of `app_synced_at` is the
   token-fenced `markSynced()` (one payment, one token). The backfill
   therefore cannot be accidentally re-executed as a runtime repair.

**Component boundaries preserved:** all outbox/lease/issue SQL is against
`payments`-owned tables only; application transitions go exclusively through
the `changeStatus` port; `EventMap` is unchanged.

## 6. Files changed

**Created:**
- `backend/migrations/002_payment_lifecycle.sql` — `cancelled` enum value +
  partial unique index `uq_payments_one_pending` (applied to `scd-db` via
  `npm run migrate`).
- `backend/migrations/003_payment_recovery_outbox.sql` — recovery columns
  (`app_synced_at`, `recovery_token`, `recovery_lease_until`), one-time
  backfill of legacy final rows, `payment_outbox`,
  `payment_recovery_issues` (applied to `scd-db`).
- `backend/src/components/payments/types.ts` — statuses, outcomes, row/DTO
  types (`PaymentRow` recovery fields, `OutboxRow`, `RecoveryIssueRow`,
  `APP_TARGET_BY_PAYMENT`), `toSafePayment`.
- `backend/src/components/payments/repository.ts` — all `payments`,
  `payment_outbox`, `payment_recovery_issues` SQL: token-conditional
  `claimPendingOperation` / `claimRecoveryOperation` / `finalizeWithOutbox` /
  `compensate` / `failFromPending` / `markSynced` / `releaseLease`, plus
  recovery/outbox candidate queries.
- `backend/src/components/payments/recovery.ts` — `recoverOne`,
  `recoverPayments`, `recoverOneById`, `recoverForApplication`,
  `dispatchOutbox`, `deliveryBackoffSeconds`, `runPaymentSweep`.
- `backend/src/components/payments/service.ts` — `initiate`, `mockResult`,
  `list` + validation, gates, lease-based mock result, compensation, lazy
  recovery hooks, event publish.
- `backend/src/components/payments/routes.ts` — the three endpoints.
- `backend/src/components/payments/index.ts` — component "ball".
- `backend/tests/payments.unit.test.ts` — rewritten (~30 tests).
- `backend/tests/payments.api.test.ts` — in-memory repository mock with
  lease/outbox/issue semantics, 32 tests.
- `backend/tests/payments.recovery.test.ts` — 30 tests (lease, fencing,
  error classification, outbox, dispatcher, recovery sweep).
- `backend/integration/payment-concurrency.test.ts` — 2 real-PostgreSQL tests.
- `backend/integration/payment-recovery.test.ts` — 13 real-PostgreSQL tests
  (crash recovery, concurrent claims, lease expiry, stale-token fencing for
  compensation AND issue inserts, outbox delivery rules, at-least-once
  redelivery, HTTP flows, lazy recovery).
- `docs/reports/TASK-07-PAYMENT-ADAPTER.md` (this file).

**Modified:**
- `backend/src/core/config.ts` — `paymentFeeAmount` / `paymentFeeCurrency`
  (env-driven, synthetic defaults, fail-fast validation).
- `backend/src/core/eventBus.ts` — handlers may return `void |
  Promise<void>`; `publish()` attaches `.catch()` to promise results;
  new `publishAck(): Promise<{subscribed, acked}>`; comments distinguish
  fire-and-forget `publish()` (no delivery guarantee, no retry) from awaited
  `publishAck()` (outbox, at-least-once); **`EventMap` unchanged**.
- `backend/src/app.ts` — import + mount `paymentsRouter`.
- `backend/src/index.ts` — `createApp()` → `await runPaymentSweep()` →
  60s `unref()`ed interval → `app.listen()`.
- `backend/tests/eventBus.test.ts` — +5 tests for async handlers and
  `publishAck`.
- `backend/tests/{applications,review}*.{unit,api}.test.ts` — subscriber
  callbacks wrapped in braces (handler return-type fix only; no assertions
  changed).

No Tasks 1–6 code, tests, `EventMap` contract or existing tests were changed
or weakened.

## 7. Test results (actual)

| Check | Result |
|---|---|
| TypeScript typecheck | ✅ clean, 0 errors (`npx tsc --noEmit -p tsconfig.json`) |
| Unit tests (`payments.unit.test.ts`) | ✅ **30/30** |
| API tests (`payments.api.test.ts`) | ✅ **32/32** |
| Recovery tests (`payments.recovery.test.ts`) | ✅ **30/30** |
| EventBus tests (incl. +5 async/`publishAck`) | ✅ **11/11** |
| **Full backend suite** (`npx jest`) | ✅ **16 suites, 460/460 passed** (Tasks 1–6 untouched and green) |
| Build (`tsc -p tsconfig.build.json`)` | ✅ clean |
| **PostgreSQL integration** (`npm run test:integration`) | ✅ **3 suites, 16/16 passed** (review 3 + payment-concurrency 2 + payment-recovery 13) |
| Migration 002 on `scd-db` | ✅ applied; enum `pending/confirmed/failed/cancelled`; index `uq_payments_one_pending` present |
| Migration 003 on `scd-db` | ✅ applied **once** via `schema_migrations` tracking (rows 001/002/003 present; re-runs skip); recovery columns present; backfill = 0 unsynced legacy final rows; `payment_outbox` / `payment_recovery_issues` created; backfill statement exists only in the migration file (no runtime reapplier) |

**Unit** (mocked ports + repository, REAL EventBus): approved-gate loop over
all 6 non-approved statuses → 409; 404 propagation; 23505 → 409; insert DB
failure → original error, no transition; initiate compensation
(`failFromPending(id, token)` on the fresh pending row) +
compensation-failure logging; success/failure/cancel → correct
`finalizeWithOutbox`/`compensate` target, `changeStatus` target
(`registered`/`approved`), exact `payment.confirmed` payload
(`{applicationId, userId, paymentId, amount:5000, txId, confirmedAt}`) once on
success only; stale-approved skip; invalid outcome → 400 before any load;
missing/foreign payment → 404; non-pending → 409; concurrent-loser null →
409; post-confirm/post-fail compensation with no event; list access rules.

**Recovery unit** (`payments.recovery.test.ts`): token-conditional claim
single-winner; finalize-with-outbox inserts the row only for `confirmed`;
compensate reverts + deletes undelivered outbox under the token;
`markSynced` sets `app_synced_at`; dispatcher marks delivered only on
`subscribed > 0 && acked === subscribed`, otherwise retry with backoff
(5s doubling, cap 300s, `last_error` recorded); no delivery before sync;
sweep skips leased rows, records unexpected-status issues, never throws;
lazy-recovery entry points; `runPaymentSweep` wires both.
**Error classification (reliability round):** genuine 404 (real `AppError`,
404) from `getById` → `missing` issue; transient `getById` failure (db
outage) → logged `(will retry)`, lease released, **no issue**; transient
`changeStatus` failure with re-read still `payment_pending` → logged, retry
later, **no issue**; `changeStatus` failure with re-read at an unexpected
status → issue; re-read genuine 404 → `missing` issue; re-read transient
failure → logged, **no issue**.

**API** (real app + real state machine + real EventBus + in-memory repos):
201 happy path with `payment_initiated` history (actor = student, no event);
forged body ignored; every non-approved status → 409; duplicate pending →
409 with no transition; **concurrent initiation → exactly [201, 409]**, one
pending row, one transition; stale-orphan heal (5-min threshold); all three
outcomes with history actions `payment_confirmed`/`payment_failed` and
application statuses `registered`/`approved`; failure → retry → confirm chain;
**duplicate confirm → 409, one event/one transition**; conflicting confirm
after failure → 409, state unchanged; **concurrent confirmations → exactly
[200, 409]**, one event, one transition; invalid outcomes → 400 with payment
untouched; forged status/tx/amount ignored; 404/400/403/401 gates; history
access rules (owner/registrar/other-student/missing/empty); plus reliability
tests: outbox row written with the confirmed payment, mock-result on a
crashed (unsynced) payment heals first then 409, initiate on an application
stuck in `payment_pending` heals first, dispatcher backoff resets after a
successful delivery.

**PostgreSQL integration** (`integration/payment-concurrency.test.ts`, real
`scd-db`, real routes/repos/EventBus, unique synthetic rows cleaned up in
`afterAll` even on failure):
1. *Concurrent initiation* → exactly `[201, 409]`; **one** pending payment
   (amount `5000.00 ETB`, `MOCK-TX-*`); exactly one `payment_initiated`
   transition; no event.
2. *Concurrent confirmation* → exactly `[200, 409]`; application `registered`
   with exactly one new `payment_confirmed` history row; payment `confirmed`
   with `confirmed_at`; exactly **one** `payment.confirmed` event matching
   the winner (payload asserted in full).

**PostgreSQL integration** (`integration/payment-recovery.test.ts`, 13
tests, real `scd-db`, real repository/recovery/EventBus, synthetic rows
cleaned in `afterAll`):
1. *Crash recovery* — confirmed → `registered`, failed/cancelled → `approved`
   via `recoverPayments()`, then a second sweep is **idempotent** (no double
   transition, no double event).
2. Unexpected application status → `payment_recovery_issues` row, payment
   never discarded.
3. *Two concurrent workers* claim the same payment → exactly one non-null
   token.
4. *Expired lease* → reclaimed with a **new** token different from the
   crashed worker's.
5. *Stale token* → `compensate` with an old token cannot revert a finalized
   payment.
6. *Stale token cannot insert a recovery issue* — after another worker
   reclaims the lease, the old token's `markRecoveryIssue` returns `false`
   (0 rows); the current token inserts normally; after `markSynced` even the
   current token returns `false` (payment already synchronized).
7. *No delivery before sync* — outbox row stays undelivered even with a
   subscriber, until `app_synced_at` is set.
8. *Zero subscribers* → row stays queued with `last_error = 'acked 0/1
   subscribers'`, never marked delivered.
9. *Failed async subscriber* → row retried after backoff, second dispatch
   succeeds once the handler stops failing.
10. *Crash after ack, before delivered flag* → redelivery (**at-least-once**,
    handler runs again).
11. *HTTP flow* — mock success via the real endpoint queues the outbox row
    and delivers it to a live subscriber (event payload asserted).
12. *Mock-result retry on a crashed payment* — heals the application first,
    then returns 409 (lazy recovery).
13. *Initiate retry on an application stuck in `payment_pending`* — heals
    first, then proceeds normally (lazy recovery).

**Live API checks** (server + `scd-db`, stopped afterwards, port 4000 free):

| Check | Result |
|---|---|
| initiate app 4 (approved, forged body) | **201**; payment `5000.00 ETB`, `MOCK-TX-*`, app `payment_pending` (forged amount/currency/tx ignored) |
| GET payments (owner / registrar / other student) | **200 / 200 / 404** |
| mock-result success (payment 12) | **200**; payment `confirmed` + `confirmed_at`; app `registered` |
| duplicate confirm | **409** ("no longer pending") |
| initiate on draft / rejected | **409** (status in message) |
| initiate on other student's application | **404** |
| registrar initiate / no token / bad id / bad outcome | **403 / 401 / 400 / 400** |
| app 7 full cycle: submit → approve → initiate → **failure** → retry → **cancel** → retry → **success** | 200/201 each step; final app `registered` |
| PostgreSQL verification | payments 12 `confirmed`, 13 `failed`, 14 `cancelled`, 15 `confirmed` — all `5000.00 ETB`; apps 4 & 7 `registered`; app 7 history exactly `create, submit, approve, payment_initiated, payment_failed, payment_initiated, payment_failed, payment_initiated, payment_confirmed` (actor 10 for all payment actions, actor 9 for approve) |

Synthetic rows left as allowed test data: payments 12–15 and applications 4/7
(final states). Throwaway live-check user deleted; integration-test rows
cleaned (0 leftovers).

## 8. Remaining risks / follow-ups

- **No Notification subscriber yet** — `payment.confirmed` has no live
  subscriber (Task 8); publish/delivery behavior verified by tests only.
  The Notification **dedup key `payment.confirmed:<paymentId>`** is
  documented here for Task 8 but deliberately **not implemented** in this
  task.
- **Delivery is at-least-once, never exactly-once.** A crash between
  `publishAck()` success and the `delivered_at` write causes redelivery
  (integration test 10 proves it). Duplicate delivery is therefore possible
  on any dispatch; consumers must be idempotent — that is the contract; no
  stronger guarantee is claimed.
- **In-memory outbox mock divergence:** `payments.api.test.ts` runs against
  an in-memory repository that simulates lease/outbox semantics in JS; the
  SQL itself is only exercised by the real-PostgreSQL integration tests.
  (Consistent with the existing mock-repository pattern used across Tasks
  1–6; real SQL coverage lives in `integration/`.)
- The operation lease (30s) and delivery lease (30s) are per-row database
  fences — safe across processes/instances because every write is
  token-conditional; a crashed worker's lease must expire before another
  worker can reclaim (recovery is therefore delayed up to 30s after a
  crash — by design, to prevent double-writes).
- The startup sweep runs once before `listen()` and every 60s afterwards
  (`unref()`ed interval); a payment interrupted by a crash is healed on the
  next sweep, not instantly.
- `docs/ARCHITECTURE.md` §5 still describes an earlier endpoint sketch
  (`POST /api/payments`, `POST /api/payments/:id/confirm`); the Task 7
  specification endpoints above are what is implemented and tested. The
  architecture doc was left untouched (shared document, docs owner M5) —
  update it when Task 7 is reviewed.
- The mock-result endpoint is an authenticated simulation, not a real
  webhook: no gateway signature/secret exists because there is no gateway
  (by design — sandbox only, no real money).
- Payment fee is per-process configuration: rows record the fee at creation
  time; changing the env var later does not rewrite existing rows (correct
  behavior, documented here).
- No rate limiting on initiation (consistent with the rest of the app).
- **Nothing committed or pushed.**
