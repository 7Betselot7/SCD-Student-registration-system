# Task 3 — Application Management Component: Final Report

- **Project:** P7 — Student Registration and Approval System (SWEG5107)
- **Branch:** `task/03-application-management` (base: `4a1d4b4` Task 2)
- **Status:** Complete, verified, **not committed** — awaiting project-manager review
- **Date:** 2026-12-16

---

## 1. What was implemented

A logical component at `backend/src/components/applications/` mirroring the
Authentication component's structure (routes / service / repository / types /
index). It owns **writes** to the `applications` and `application_status_history`
tables and the application state machine.

### Responsibilities

| Area | Behavior |
|------|----------|
| Create draft | Authenticated **student** creates a draft; status is always `draft` — never read from the body |
| View | Students list/read **their own** applications; registrars list/read **all** (per `IMPLEMENTATION_PLAN` "list/get for both roles"). Someone else's id → **404** (existence not revealed) |
| Edit | Students edit `program_name` **only** while status is `draft` or `needs_adjustment`; 409 otherwise |
| Submit | `draft` → `submitted`; sets `submitted_at`; history action `submit`; publishes `application.submitted` **after** the transaction commits |
| Resubmit | `needs_adjustment` → `submitted`; history action `resubmit`; publishes `application.resubmitted`; the current status is **never** `resubmitted` |
| Status history | Creation (`from_status NULL → draft`, action `create`) and every transition, with `created_at` and `actor_id` |
| State machine | Full transition table enforced by the `changeStatus` port — including later review/payment moves (8 legal, 41 illegal pairs, all unit-tested) |

### Legal transitions owned/enforced (ARCHITECTURE §1)

```
draft              → submitted
submitted          → approved | rejected | needs_adjustment
needs_adjustment   → submitted          (resubmit action)
approved           → payment_pending    (port for Payment, Task 8)
payment_pending    → registered | approved (port for Payment, Task 8)
rejected, registered → (final — nothing)
```

Approval, rejection, payment and registration **endpoints are not implemented**
(Task 6/8); only the transition-table entries exist in `changeStatus` as
required by the implementation plan ("full state machine incl.
payment_pending/registered").

### Security / validation applied

- Every endpoint requires `authenticate`; create/edit/submit/resubmit additionally
  require `requireRole('student')` (registrar → 403).
- Identity (`student_id`, `actor_id`) always comes from `req.user` — request
  bodies are only ever read for `program_name` (mass-assignment of `id`,
  `student_id`, `status`, timestamps is impossible; proven by tests).
- Ownership enforced on get/edit/submit/resubmit/history; cross-student access
  → 404, never 403 (no existence disclosure).
- All SQL parameterized; `program_name` validated (non-empty string, ≤ 255);
  `:id` path params must be positive safe integers (else 400).
- Status + history row written in **one transaction** (`withTransaction`,
  added to `core/db.ts`); the UPDATE carries `WHERE status = <expected>` as an
  optimistic lock (concurrent change → 409, no event published).

### Component integration

- **Required sockets:** `o-Auth` (`authenticate`, `requireRole` imported from
  `components/auth` index) and `core/EventBus` (`publish` only).
- **Provided ports exported from `index.ts`:** `changeStatus(id, nextStatus,
  reason?, actorId?)`, `getById(id)`, `assertOwnership(id, userId)`,
  `getReportRows(filters)` — for Review, Payment, Documents and Reports
  (Tasks 5/6/8/9). No dependency on Document Management; no circular imports;
  no reads of other components' tables (history exposes `actor_id` only — no
  join to `users`).

### Documented deviations

1. **History action name:** the implementation plan prose says history row
   `resubmitted`, but the migration comment and ARCHITECTURE §1 state-machine
   table both specify action **`resubmit`** — the schema + architecture win.
   The *event* remains `application.resubmitted` exactly per the EventMap
   contract.
2. **`changeStatus` signature:** architecture documents
   `changeStatus(id, nextStatus, reason?)`; a 4th **optional** `actorId`
   parameter was added so history rows record who acted (required by "available
   actor information"). Backward compatible with the documented call shape.
3. **`getReportRows` date semantics:** date-only values (`YYYY-MM-DD`) expand
   to the full UTC day (`fromDate` → 00:00:00.000Z, `toDate` → 23:59:59.999Z)
   so "date range" filters behave intuitively; filters are validated
   (unknown status / unparsable date / `fromDate > toDate` → 400).

---

## 2. Files created and modified

### Created (8)

| File | Purpose |
|------|---------|
| `backend/src/components/applications/types.ts` | `ApplicationStatus`, `ApplicationRow`, `StatusHistoryRow`, `ReportFilters` |
| `backend/src/components/applications/repository.ts` | Parameterized SQL; transactional create/transition; `getReportRows` |
| `backend/src/components/applications/service.ts` | Validation, ownership, state machine, 4 ports, event publishing |
| `backend/src/components/applications/routes.ts` | 7 REST endpoints |
| `backend/src/components/applications/index.ts` | Component public API |
| `backend/tests/applications.unit.test.ts` | 109 unit tests |
| `backend/tests/applications.api.test.ts` | 40 Supertest API tests (in-memory fake repository) |
| `backend/tests/db-transaction.test.ts` | 5 `withTransaction` tests (added by the final source-code audit and the robustness fix — see §7) |

### Modified (3)

| File | Change |
|------|--------|
| `backend/src/core/db.ts` | Added generic `withTransaction(fn)` (COMMIT/ROLLBACK, connection always released) — additive, Task 1/2 code untouched |
| `backend/src/app.ts` | Mounted `applicationsRouter` after `authRouter` |
| `README.md` | Applications endpoint documentation + status update |

---

## 3. API endpoints (as implemented)

All under `Authorization: Bearer <JWT>`; errors are `{ "error": "<message>" }`.

| Method | Path | Who | Success | Failure cases |
|--------|------|-----|---------|---------------|
| POST | `/api/applications` | student | **201** `{ application }` — body `{ program_name }`; status always `draft`; history `create` row | 401 no token · 403 registrar · 400 missing/empty/non-string/`>255` `program_name` |
| GET | `/api/applications` | student → own; registrar → all | **200** `{ applications: [...] }` newest first | 401 |
| GET | `/api/applications/:id` | owner or registrar | **200** `{ application }` | 401 · 400 non-numeric id · 404 missing or not owned |
| PATCH | `/api/applications/:id` | student owner | **200** `{ application }` — only `program_name` read from body | 401 · 403 registrar · 404 not owned · 409 status not `draft`/`needs_adjustment` · 400 invalid body · 409 concurrent change |
| POST | `/api/applications/:id/submit` | student owner | **200** `{ application }` — `draft`→`submitted`, `submitted_at` set, history `submit`, event `application.submitted` | 401 · 403 · 404 not owned · 409 not draft (incl. double submit) |
| POST | `/api/applications/:id/resubmit` | student owner | **200** `{ application }` — `needs_adjustment`→`submitted`, history `resubmit`, event `application.resubmitted` | 401 · 403 · 404 not owned · 409 wrong status |
| GET | `/api/applications/:id/history` | owner or registrar | **200** `{ history: [...] }` oldest first — `from_status`, `to_status`, `action`, `actor_id`, `comment`, `created_at` | 401 · 404 not owned/missing |

Statuses (`draft`, `submitted`, `needs_adjustment`, `approved`, `rejected`,
`payment_pending`, `registered`) are **never** accepted from a client — only
service-to-service `changeStatus` moves them.

---

## 4. Tests and actual results

**Command:** `npm run typecheck && npm test && npm run build` (in `backend/`)

| Check | Result |
|-------|--------|
| Typecheck | ✅ clean, 0 errors |
| Jest (before final audit) | ✅ **8 suites, 225/225 tests passed** — the claimed 225 independently re-verified during the source-code audit |
| Jest (after final audit added `db-transaction.test.ts`) | ✅ **9 suites, 229/229 tests passed** |
| Jest (after `withTransaction` robustness fix) | ✅ **9 suites, 230/230 tests passed** (15.5 s) |
| Build | ✅ clean |

**Test count:** 76 (Tasks 1–2) + **149 new in Task 3** = 225, then +4 transaction
tests added by the final audit = 229, then +1 rollback-failure test from the
robustness fix = **230 total**.
Breakdown: `applications.unit.test.ts` **109**, `applications.api.test.ts` **40**,
`db-transaction.test.ts` **5**.

Unit coverage highlights:
- Create validation (5 rejection cases) + mass-assignment protection.
- Ownership matrix: own/other/missing/registrar for get, assertOwnership,
  getById, list (student vs registrar routing), history.
- Edit: draft ✓, needs_adjustment ✓, **5 non-editable statuses → 409**,
  cross-student → 404 (checked before status), concurrent guard → 409.
- Submit: happy path + event payload, **6 non-draft statuses → 409**,
  cross-student → 404, **no publish when the transaction rejects**, lost
  optimistic-lock race → 409 without publish.
- Resubmit: happy path + event, **6 wrong statuses → 409**, 404 cross-student,
  no publish on failure.
- **Complete transition table:** all 8 legal pairs (with expected history
  action asserted) + **all 41 illegal pairs → 409** with no write attempted;
  explicit `resubmitted`-as-status rejection; enum membership test.
- `getReportRows`: pass-through, status filter, date-only day expansion,
  4 rejection cases (bad status, bad date, inverted range).
- Error shape: every thrown error is `AppError` with 4xx status.

API coverage highlights: 401 on all 7 endpoints without a token; 403 for
registrar on all 4 student-only endpoints; create/list/get/edit/submit/
resubmit/history happy paths; ownership isolation (404s, body unchanged);
mass-assignment attempts ignored; double-submit 409 with a single event;
history action sequence `[create, submit, return, resubmit]` end-to-end;
event capture (`application.submitted` then `application.resubmitted`).

---

## 5. Live verification results (real PostgreSQL, `scd-db`)

Server: `node dist/index.js`; stopped afterwards — **port 4000 free**.

| # | Check | Actual result |
|---|-------|---------------|
| 1 | Register students A(id 7), B(id 8); login A/B + registrar(id 4) | tokens issued |
| 2 | Create with body `{status:"approved", student_id:999, id:777}` | **201**, `student_id:7` (token), `status:"draft"` — body ignored |
| 3 | List as A / registrar / B | `[1 app]` / `[1 app]` / `[]` — isolation correct |
| 4 | GET owner / other / `abc` / 999 | **200 / 404 / 400 / 404** |
| 5 | PATCH draft | **200**, name updated, still `draft` |
| 6 | Submit | **200** `status:submitted`, `submitted_at` set |
| 7 | Double submit / PATCH after submit / resubmit-from-submitted | **409 / 409 / 409** |
| 8 | Student B: GET/PATCH/submit A's application | **404 / 404 / 404** |
| 9 | Registrar: create/PATCH/submit | **403 / 403 / 403**; registrar list **200** |
| 10 | No `Authorization` header | **401** |
| 11 | `changeStatus` port: `submitted→registered` (illegal) | **409** `Invalid status transition` |
| 12 | `changeStatus` port: `submitted→resubmitted` | **409** — never a status |
| 13 | `changeStatus` port: `submitted→needs_adjustment` (actor 4, reason) | `needs_adjustment` ✓ |
| 14 | `getReportRows` live SQL | all→1 row; `status=needs_adjustment`→1 (all match); `fromDate=2030-01-01`→0; same-day range→1; `status=resubmitted`→**400** |
| 15 | **Transaction rollback proof** | first port run passed a nonexistent `actor_id` (9) → FK violation `23503` on `application_status_history_actor_id_fkey` → transaction rolled back (status stayed `submitted`, history id 3 absent) — `withTransaction` confirmed correct against real PostgreSQL |
| 16 | PATCH after return → resubmit | **200** → **200** `status:submitted` |
| 17 | History via API | 4 rows: `create`(actor 7) → `submit`(actor 7) → `return`(actor 4, comment) → `resubmit`(actor 7), oldest first |
| 18 | Registrar reads history | **200** |
| 19 | `psql` final state | 1 application `submitted`; 4 history rows; no `resubmitted` anywhere |

---

## 6. Remaining limitations

- **Nothing committed or pushed.** Corrected changed-path count (the earlier
  draft said 6, which was wrong — it collapsed untracked directories):
  `git status --short -uall` showed **11 paths** at audit start (3 modified —
  `README.md`, `backend/src/app.ts`, `backend/src/core/db.ts`; 5 component
  files; 2 application test files; this report) and **12 paths** after the
  audit added `backend/tests/db-transaction.test.ts`. Suggested message when
  approved: `feat: application management component - drafts, submit/resubmit, state machine (Task 3)`
- **Review/Payment/Reports endpoints are not implemented** — only their
  `changeStatus`/`getById`/`getReportRows`/`assertOwnership` ports exist
  (Tasks 6/8/9).
- **Submit performs no document-completeness check** — deliberate per
  ARCHITECTURE §2.2 (avoids a Documents → Applications cycle).
- **Synthetic live-DB data:** application id 1 (`app.owner@example.edu`,
  student id 7) and users 7/8 remain from verification — synthetic only, not
  deleted without permission.
- **`PATCH` ignores unknown body fields** rather than returning 400 — safe
  (nothing applied) but permissive; OpenAPI contract (Task 4) will document
  the accepted schema.
- The plan's testing sentence in the assignment message was truncated
  ("At minimum 2…"); coverage here is comprehensive unit + API tests for every
  endpoint and rule — send the full sentence if a specific minimum was intended.

---

## 7. Final source-code audit (post-implementation review)

Focused audit of `service.ts`, `index.ts`, `repository.ts`, `routes.ts`,
`core/db.ts` and the application test files. Findings against the five
requested areas:

### 7.1 `changeStatus` port — ✅ clean

- **Internal-only:** the only references in `src/` are `service.ts`
  (definition) and `index.ts` (export for other components). `routes.ts` never
  calls it — verified by grep; the seven HTTP handlers call only
  `create/list/get/update/submit/resubmit/getHistory`.
- **Complete transition table:** `ALLOWED_TRANSITIONS` enumerates all 8 legal
  pairs over all 7 statuses (`rejected`/`registered` empty); unit tests generate
  all 49 from→to combinations and assert 8 allowed + **41 rejected with 409**
  and no write attempted. `resubmitted` explicitly rejected as a status.
- **No student manipulation of `actorId`:** HTTP `submit`/`resubmit`/`create`
  pass `req.user!.userId` only; no route reads `actorId`, `status`, `reason`
  or `nextStatus` from any request body (`grep req.body` shows only
  `program_name` inputs). `requireRole('student')` guards all four mutating
  endpoints (registrar → 403, proven by tests).
- **Ownership vs authorization split:** Authentication owns identity + role
  gates (`authenticate`/`requireRole`); Application Management owns ownership
  (`assertOwnership`/`loadVisible` → 404) and the state machine; the
  ownership-free ports (`changeStatus`, `getById`) are deliberately
  service-to-service — Review/Payment supply their own actor after their own
  registrar-role gate (documented in `index.ts`).

### 7.2 Transactions — ✅ code correct; one coverage gap found and fixed

- `withTransaction` checks out **one** `PoolClient`, runs `BEGIN` → `fn(client)`
  → `COMMIT`, and on any error attempts `ROLLBACK` before rethrowing. The
  `finally` block **always** releases the client (including when `BEGIN`, the
  callback or `COMMIT` fails), and a `pool.connect()` rejection happens before
  the `try`, so nothing is released. **Robustness fix (post-audit):** the
  original transaction error is never replaced by a rollback error — the
  rollback failure is captured instead of thrown, and passed to
  `client.release(err)` so the pool **discards** the broken client rather than
  returning it for reuse; a healthy path still calls plain `client.release()`.
- Application + history writes are atomic: `repository.create` and
  `repository.applyTransition` both run their two statements on the **same
  client** inside `withTransaction`. Live proof: the Task-3 FK violation
  (nonexistent `actor_id`) rolled back both the UPDATE and the INSERT.
- Events publish only after commit: `submit`/`resubmit` await
  `runTransition` → `withTransaction` completes (COMMIT done) **before**
  `eventBus.publish`; on rejection the publish line is never reached —
  unit-tested ("does NOT publish when the transaction fails", both events).
- **Gap found:** `withTransaction` had no automated tests (application tests
  mock the repository; the only evidence was the manual live run). **Fixed**
  with `backend/tests/db-transaction.test.ts` (5 tests, `pg` mocked): success
  path uses one dedicated client (`BEGIN`/`COMMIT`, same instance passed to the
  callback, released once), failure path does `ROLLBACK` + release + rethrow,
  failed `COMMIT` still attempts `ROLLBACK` then releases, a `pool.connect`
  failure releases nothing, and a **failed `ROLLBACK` calls
  `release(error)` while the original error is rethrown unchanged**.
  Result: **230/230 passing**.

### 7.3 Component boundaries — ✅ clean

- SQL in `repository.ts` touches only `applications` and
  `application_status_history` (grep of `FROM/INTO/UPDATE`); no join to `users`
  (history exposes `actor_id` only); no reads of Documents/Review/Payment/
  Notification tables.
- Exported ports cover every consumer required by ARCHITECTURE §2:
  Review → `changeStatus` + `getById`; Payment → `changeStatus` + `getById`;
  Documents → `assertOwnership`; Reports → `getReportRows` (with validated,
  normalized filters).
- No circular dependencies: applications imports only `core/*` and `../auth`
  (`Role` is a type-only import in `service.ts`; middleware import in
  `routes.ts`); grep confirms auth never imports applications; no
  applications → documents/review/payments/notifications/reports imports.

### 7.4 Testing — ✅ claimed numbers verified

- Re-ran the suite during the audit: **8 suites, 225/225 passed** exactly as
  claimed (109 unit + 40 API + 76 from Tasks 1–2); after adding the
  transaction tests: **9 suites, 229/229**.
- Key security/failure scenarios confirmed present: 401 on all 7 endpoints,
  403 for registrar on all 4 mutations, cross-student 404s (get/patch/submit/
  resubmit/history), mass-assignment attempts ignored (create + patch),
  409 status gates (6 non-editable statuses, 6 non-draft submits, 6 wrong
  resubmit statuses, double-submit), no-event-on-failure (×3), optimistic-lock
  409s, complete 49-pair transition table, `getReportRows` filter validation,
  end-to-end lifecycle history `[create, submit, return, resubmit]`.

### 7.5 Documentation — ✅ corrected

- Changed-path count corrected from the incorrect "6" to the actual
  `git status --short -uall` output: **11** at audit start, **12** after this
  audit's new test file (broken down in §6).
- Test results re-verified and updated to the actual 225 → 229; all other
  implementation details preserved.

### Observation (not a defect)

`parseId` accepts any numerically-parseable string (`Number('0x10') === 16`),
so `/api/applications/0x10` resolves to id 16 instead of 400. No security or
correctness impact — ids remain positive safe integers, all queries are
parameterized, and ownership checks still apply; recorded here rather than
changing working code unnecessarily.
