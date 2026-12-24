# Task 8 — Notification Component

**Branch:** `task/08-notification` (base: `57cfbf6`)
**Date:** 2026-12-19
**Scope:** Notification Component + the four §4.1 event contracts — in-app
records only (no email/SMS/paid services). Excludes Report Management, the
OpenAPI contract file (deferred, recorded in `IMPLEMENTATION_PLAN.md` Task 4)
and the frontend notification list (Task 11).

## 1. Component responsibilities and interfaces

**Responsibilities** (owner of the `notifications` table):
- Persist event-triggered in-app notification records from the four §4.1
  events.
- Fan out `application.submitted` / `application.resubmitted` to the student
  **and every registrar**, atomically (one transaction for the whole batch).
- Expose caller-scoped list / unread-count / mark-as-read HTTP endpoints.
- Deduplicate at-least-once `payment.confirmed` deliveries via a unique
  `dedup_key`.

**Provided interface** (`backend/src/components/notifications/index.ts`):

| Interface | Kind | Contract |
|---|---|---|
| `notificationsRouter` | HTTP | see §2 |
| `notify({ userId, type, message, applicationId?, dedupKey })` | internal port | persists one record; duplicate `dedupKey` → no-op, not an error |
| `subscribeNotificationHandlers(bus, deps)` | wiring | registers the four §4.1 handlers once (idempotent); `deps.getUserIdsByRole` injected by `app.ts` |

**Required interfaces (sockets):**
- **core/EventBus** — `subscribe()` to `application.submitted`,
  `application.resubmitted`, `review.decided`, `payment.confirmed`
  (`EventMap` unchanged — Task 8 added no event).
- **Authentication** — `authenticate` middleware (HTTP) **plus** the
  `getUserIdsByRole('registrar')` port, **injected through `app.ts`** (the
  composition root per ARCHITECTURE §5). This component never imports the
  Auth repository and never queries the `users` table.
- **notifications table** via own repository only (no cross-component SQL).

## 2. Endpoint contracts (actual)

All three require a valid JWT (`authenticate`); both roles are allowed —
authorization is ownership-scoped by the JWT subject, never by the body.

### `GET /api/notifications` — list own notifications
- **200** `{ notifications: SafeNotification[] }` — caller's rows only,
  newest first (`created_at DESC, id DESC`).
- `SafeNotification` = `{ id, userId, type, message, applicationId, isRead,
  createdAt }` (camelCase; the internal `dedup_key` is never exposed).
- **401** missing/invalid token.

### `GET /api/notifications/unread-count` — caller-scoped unread count
- **200** `{ count: number }` — rows of the caller with `is_read = false`.
- **401**.

### `POST /api/notifications/:id/read` — mark one read
- **200** `{ notification: SafeNotification }` with `isRead: true`.
  Idempotent: re-reading an already-read row returns 200 again.
- **400** invalid id (`0`, non-numeric, unsafe integer).
- **404** row missing **or owned by another user** — identical response, so
  existence of foreign notifications is never revealed (ownership protection:
  the UPDATE filters `WHERE id AND user_id = caller`).
- **401**.

## 3. Event → notification mapping (ARCHITECTURE §4.1)

| Event | Recipients | Message | `dedup_key` |
|---|---|---|---|
| `application.submitted` | student + every registrar | student: "Application submitted for review"; registrar: "New application awaiting review" | `application.submitted:<applicationId>:student` / `…:registrar:<registrarId>` |
| `application.resubmitted` | student + every registrar | student: "Application resubmitted"; registrar: "Adjusted application resubmitted" | `application.resubmitted:<applicationId>:student` / `…:registrar:<registrarId>` |
| `review.decided` | student only | "Application approved\|rejected\|returned for adjustment" + `: <comment>` when the comment is non-empty | `review.decided:<applicationId>:<decision>:<decidedAt>` |
| `payment.confirmed` | student only | "Payment confirmed — registration complete" | **`payment.confirmed:<paymentId>`** |

`type` column = event name. Every row carries `application_id` (all payloads
provide it). `decidedAt` in the decided key distinguishes successive
decisions on one application (return → resubmit → decide again) while a
redelivery repeats it verbatim.

**Registrar fan-out:** the submitted/resubmitted payloads carry no registrar
id, so all `role='registrar'` users are notified via the injected
`getUserIdsByRole('registrar')` port.

## 4. Delivery guarantees and atomicity

- **`payment.confirmed` — awaited outbox path (unchanged from Task 7):**
  the handler `await`s persistence before resolving, so `publishAck()` counts
  it as acked only after the row is committed; failures reject →
  `acked < subscribed` → the outbox dispatcher retries with backoff
  (at-least-once). Duplicate delivery hits `ON CONFLICT (dedup_key) DO
  NOTHING` → exactly one row (proven with real PostgreSQL, integration test 3).
- **The other three events — fire-and-forget (unchanged architecture):**
  handler failures are logged by the EventBus and never block or fail the
  originating business operation (`publish()` does not throw).
  **No automatic retry exists for these three events** — an unrecoverable
  handler failure means that notification is not created (documented
  limitation, verified by unit tests).
- **Atomic fan-out:** for submitted/resubmitted the recipient batch
  (student + all registrars) is resolved first and persisted in ONE
  `withTransaction` batch — all rows or none (integration test 4 forces a
  mid-batch failure and proves the first row rolls back). Dedup keys remain
  unique inside the batch.
- **Idempotency:** every row has a stable `dedup_key`
  (`notifications.dedup_key VARCHAR(160) UNIQUE`, migration 004); all inserts
  are `INSERT … ON CONFLICT (dedup_key) DO NOTHING`. Duplicate deliveries —
  of `payment.confirmed` (real outbox risk) and of the other events
  (defensive) — create no duplicates.
- **Wiring order:** `createApp()` subscribes the handlers **before** any
  route is registered and before `src/index.ts` runs `runPaymentSweep()`, so
  the outbox dispatcher always finds a live subscriber. Subscription is
  idempotent (guarded) — repeated `createApp()` calls cannot double-register.

## 5. Files changed

**Created:**
- `backend/migrations/004_notification_dedup_key.sql` — additive
  `ALTER TABLE notifications ADD COLUMN dedup_key VARCHAR(160) UNIQUE`
  (applied once via the tracked runner; no runtime backfill).
- `backend/src/components/notifications/types.ts` — `NotificationRow`,
  `SafeNotification`, `NotifyInput`, `NotificationDependencies`.
- `backend/src/components/notifications/repository.ts` — `insertBatch`
  (single transaction, ON CONFLICT per row), `listByUser`, `countUnread`,
  `markRead` (owner-scoped UPDATE … RETURNING).
- `backend/src/components/notifications/service.ts` — `notify` port,
  `listForUser` / `unreadCount` / `markRead` + DTO projection,
  `createNotificationHandlers(deps)` with the four §4.1 handlers and
  message/dedup-key mapping.
- `backend/src/components/notifications/routes.ts` — the three §2 endpoints
  (`authenticate` only; parseId → 400; 404 for missing-or-foreign).
- `backend/src/components/notifications/index.ts` — component ball:
  router/ports exports + idempotent `subscribeNotificationHandlers(bus, deps)`.
- `backend/tests/notifications.unit.test.ts` — 16 tests (mapping, atomic
  single-batch fan-out, duplicate delivery, delivery guarantees, notify port,
  wiring idempotency).
- `backend/tests/notifications.api.test.ts` — 13 tests (auth, event →
  notification through real `createApp()` wiring, recipient isolation,
  unread/read, mark-as-read ownership/idempotency/validation).
- `backend/integration/notification.test.ts` — 5 real-PostgreSQL tests
  (schema/migration check, real HTTP fan-out, real ON CONFLICT duplicate
  delivery, batch rollback atomicity, HTTP endpoints against real SQL).
- `docs/reports/TASK-08-NOTIFICATION.md` — this report.

**Modified:**
- `backend/src/app.ts` — composition root: imports `getUserIdsByRole` from
  Auth, calls `subscribeNotificationHandlers(eventBus, { getUserIdsByRole })`
  before router registration, mounts `notificationsRouter`.
- `backend/src/components/auth/repository.ts` — new `findIdsByRole(role)`
  read port (SELECT id WHERE role — stays inside Auth's `users` ownership).
- `backend/src/components/auth/index.ts` — exports
  `getUserIdsByRole` (+ interface comment).
- `backend/tests/applications.api.test.ts`,
  `backend/tests/review.api.test.ts`,
  `backend/tests/payments.api.test.ts`,
  `backend/integration/payment-recovery.test.ts` — one-line-per-file
  `jest.mock('../src/components/notifications', …)` **opt-out**: these suites
  publish real events or assert **zero-subscriber** outbox semantics and must
  stay PostgreSQL-free; without the opt-out the new subscriber would either
  attempt real DB writes in the ordinary suite or break the "no subscribers
  yet" assertions. Notification behavior itself is covered by the new test
  files above.
- `docs/ARCHITECTURE.md` — §2.1 (new `getUserIdsByRole` Auth port), §2.6
  (mark-as-read endpoint, injected port, atomic fan-out + dedup_key),
  §4.1 (dedup-key table + delivery-guarantee rules), §5 (dependency direction
  Notification → Auth), §10 (notification test scope).
- `docs/IMPLEMENTATION_PLAN.md` — Task 4 status recorded: **OpenAPI
  `docs/openapi.yaml` is still deferred**; remaining contract work listed
  explicitly (author the spec, add the three notification endpoints, build
  the contract-test harness).

**Untouched:** `core/eventBus.ts` / `EventMap` (already complete — Task 8
changed no event contract), all event publishers, `src/index.ts`, payments /
applications / review components' logic.

## 6. Test results (actual)

| Check | Result |
|---|---|
| TypeScript typecheck | ✅ clean, 0 errors (`npx tsc --noEmit -p tsconfig.json`) |
| Notification unit tests (`notifications.unit.test.ts`) | ✅ **16/16** |
| Notification API tests (`notifications.api.test.ts`) | ✅ **13/13** |
| **Full backend suite** (`npx jest`) | ✅ **18 suites, 489/489 passed** (460 pre-existing + 29 new; Tasks 1–7 untouched and green, including the zero-subscriber outbox tests after the opt-outs) |
| Build (`npm run build`) | ✅ clean |
| **PostgreSQL integration** (`npm run test:integration`) | ✅ **4 suites, 21/21 passed** (review-concurrency + payment-concurrency + payment-recovery + **notification 5**) |
| Migration 004 on `scd-db` | ✅ applied once via `schema_migrations` (rows 001–004); `dedup_key` column + UNIQUE index present (`\d notifications`) |

**Unit** (in-memory repository with ON CONFLICT semantics, REAL handler
mapping + REAL EventBus): submitted → student + 2 registrars in exactly ONE
`insertBatch` call of 3 rows (atomicity at call level) with exact messages
and keys; resubmitted wording/keys; decided → student only, three
decision messages incl. comment, empty comment → no trailing colon, no
registrar lookup; payment.confirmed → single row with
`payment.confirmed:<paymentId>`; duplicate `publishAck` delivery → 1 row,
both acked; duplicate submitted → 3 rows not 6; payment persistence failure →
`acked 0/1` (retry visible to outbox); submitted persistence/lookup failure →
`publish()` does not throw, error logged, no row (fire-and-forget, **no
retry claimed**); `publishAck` on submitted failure → `acked 0/1`; notify
port + duplicate-key no-op; `subscribeNotificationHandlers` called twice →
one handler run.

**API** (real `createApp()` wiring, in-memory repository, stubbed
registrar port): 401 ×3 endpoints + garbage token; student's list = exactly
the three own rows newest-first with camelCase DTO and no `dedupKey`
leak; duplicate payment delivery → one row; other student → empty list and
count 0; registrar → the fan-out row only; unread-count caller-scoped and
drops after mark-read, registrar unaffected; mark-read → `isRead: true`,
second call → 200 again (idempotent); foreign id → 404 with the foreign row
left unread; `:id=0` → 400; non-existent → 404.

**PostgreSQL integration** (`integration/notification.test.ts`, 5 tests, real
`scd-db`, real wiring/repo/port, synthetic rows cleaned in `afterAll`):
1. migration 004 present (column + unique index in `information_schema` /
   `pg_indexes`).
2. real HTTP submit → handler fan-out → student row (exact message/key) +
   this run's registrar row (exact message/key) + well-formed rows for every
   recipient — polled because the event is fire-and-forget after the 200.
3. `payment.confirmed` published twice through `publishAck` → exactly one
   real row (`acked 1` both times — dedup is not an error).
4. `insertBatch([valid, NOT NULL-violating row])` → rejects AND the valid
   row is absent → **transaction rollback proven** (no partial fan-out).
5. real-SQL HTTP flows: list contains submitted + payment rows,
   unread-count consistency, registrar sees the fan-out, mark-read → 200 →
   count drops → idempotent re-read, foreign mark-read → 404 with the row
   verified still unread directly in the database.

## 7. Remaining risks / follow-ups

- **OpenAPI contract (Task 4) is still deferred** — recorded explicitly in
  `docs/IMPLEMENTATION_PLAN.md` Task 4: `docs/openapi.yaml` does not exist,
  so the three notification endpoints are documented here and in
  ARCHITECTURE §2.6 only. Remaining work: author the full spec (all
  endpoints incl. notifications) + contract-test harness (Task 10 depends
  on it).
- **Fire-and-forget events are not retried** — by design (architecture
  decision, refinement 3): a notification lost to a DB outage during
  `application.submitted` / `application.resubmitted` / `review.decided` is
  not recreated automatically. Only `payment.confirmed` has outbox retries.
- **Registrar fan-out targets every registrar** — in production-ish data
  with many registrars each submit creates one row per registrar (by
  design; §4.1 says "to registrar"). No digest/batching exists.
- **In-memory repository mocks** in the ordinary suite mirror but do not
  execute the SQL; the real SQL paths (transaction, ON CONFLICT, owner-scoped
  UPDATE) are covered by the 5 integration tests against `scd-db`.
- **Parallel integration files share one database** — the notification
  integration test therefore asserts only this run's own rows (never global
  registrar counts) and cleans up by `application_id` / `dedup_key` /
  `user_id`; a crash mid-run could leave synthetic rows (same policy as the
  other integration files).
- **Frontend notification list** (M4 shared responsibility, Task 11) is not
  part of this task — only the API exists.
- **Nothing committed or pushed** (branch `task/08-notification` created
  from `57cfbf6`; all changes remain uncommitted for review).
