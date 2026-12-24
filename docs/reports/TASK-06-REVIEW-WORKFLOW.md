# Task 6 — Review Workflow Component

**Branch:** `task/06-review-workflow` · **Base:** `65cf35b` (Task 5) ·
**Status:** implemented and verified — **not committed** (per instructions)

## 1. Component responsibility

The Review Workflow component is a code module inside the backend process
(one of the seven logical components). It lets **registrars** decide on
**submitted** applications:

- `approve` → `approved`
- `reject` → `rejected`
- `return` → `needs_adjustment` (comment mandatory)

It owns **no tables**: every status write and history row goes through the
Application Management `changeStatus` port; it publishes `review.decided`
on the shared EventBus **only after** the transition commits. The rule
"only `submitted` applications may be reviewed" is this component's own
boundary precondition (409 otherwise); the transition table itself stays
owned by Application Management — no state-machine duplication.

## 2. Endpoint contract

### `POST /api/applications/:id/review`
- **Auth:** Bearer token, role **`registrar`**
  (no token → **401**, student → **403**)
- **Body:** `{ decision: "approve" | "reject" | "return", comment?: string }`
  - `decision` invalid/missing/non-string → **400**
  - `comment` (validated in the **service layer**):
    - when present must be a string → otherwise **400**
    - **trimmed** of leading/trailing whitespace; the trimmed value is
      what gets stored and published
    - **max 2,000 characters** after trimming (`MAX_COMMENT_LENGTH`) →
      otherwise **400** (`comment must be at most 2000 characters`)
    - `return`: **required non-empty after trimming** → otherwise **400**
    - `approve`/`reject`: omitted or whitespace-only normalizes to
      **`null`** → stored as `NULL` in status history
  - All other body fields are ignored — the deciding registrar is always
    `req.user.userId` from the JWT (mass-assignment of `decidedBy`,
    `student_id`, `status`, `id` is ineffective; test-covered)
- **Path id:** positive safe integer else **400**
- **Application:** missing → **404** (`getById`); current status ≠
  `submitted` → **409** (`Only submitted applications can be reviewed
  (current status: …)`) — including the `payment_pending → approved`
  edge that the raw transition table would otherwise allow; concurrent
  modification during the write → **409** (optimistic lock from
  `changeStatus`)
- **200:** `{ application }` — the updated row (same shape as the
  Applications endpoints)
- **Side effects on success:**
  1. history row via `changeStatus`: `from_status=submitted`,
     `to_status=<mapped>`, `action = approve | reject | return`,
     `actor_id` = registrar from JWT, `comment` = **normalized** comment
     (trimmed string; `null` when omitted/whitespace-only on
     approve/reject)
  2. `review.decided` published **after** commit

## 3. Interface dependencies

| Kind | Interface | Used for |
|------|-----------|----------|
| Provided (HTTP) | `reviewRouter` → `POST /api/applications/:id/review` | registrar decisions |
| Provided (programmatic) | `decide(applicationId, decision, comment, decidedBy)` | internal port (ARCHITECTURE §4), exported via `index.ts` |
| Required | o-Auth: `authenticate`, `requireRole('registrar')` | 401/403 gates |
| Required | o-Applications: `getById` (404/409 precondition), `changeStatus` (all writes + history) | state transitions |
| Required | `core/EventBus.publish('review.decided')` | post-commit notification hook |

No SQL is written by this component; `applications` /
`application_status_history` are touched only inside Application
Management. Dependency direction: Review → Applications → (Auth, EventBus)
— no cycles. `app.ts` mounts `reviewRouter` after the existing routers.

## 4. Event payload

`review.decided` **already existed** in `EventMap`
(`backend/src/core/eventBus.ts`, Task 1 scaffold) with the exact
ARCHITECTURE §4.1 contract — no event-type changes were needed:

```ts
{
  applicationId: number;   // the reviewed application
  userId: number;          // the STUDENT owner (notification target)
  decision: 'approve' | 'reject' | 'return';
  comment: string;         // normalized comment; '' when the history
                           // comment is null (EventMap unchanged)
  decidedBy: number;       // registrar id from the JWT
  decidedAt: string;       // ISO timestamp of the transition
}
```

Published only on the success path — validation failures (400), auth
failures (401/403), 404, 409 and `changeStatus` errors never reach the
`publish` call (unit- and API-tested, including a repeated-decision
scenario where the second attempt 409s and publishes nothing).

## 5. Changed files

**Created:**
- `backend/src/components/review/types.ts` — `Decision`, `DECISIONS`,
  `STATUS_BY_DECISION` mapping
- `backend/src/components/review/service.ts` — `decide()` port:
  validation (400) → `getById` (404) → `submitted` precondition (409) →
  `changeStatus` → `publish('review.decided')`
- `backend/src/components/review/routes.ts` — `POST /api/applications/:id/review`
  with `authenticate` + `requireRole('registrar')`; actor from `req.user`
- `backend/src/components/review/index.ts` — public interface
  (`reviewRouter`, `decide`, `Decision` type)
- `backend/tests/review.unit.test.ts` — 34 tests
- `backend/tests/review.api.test.ts` — 36 tests
- `backend/integration/review-concurrency.test.ts` — PostgreSQL
  concurrency integration test (1 test, real DB + real HTTP + real
  EventBus)
- `backend/jest.integration.config.js` — separate Jest config so the
  integration test never runs as part of `npm test`
- `docs/reports/TASK-06-REVIEW-WORKFLOW.md` (this file)

**Modified:**
- `backend/src/app.ts` — import + mount `reviewRouter`
- `backend/src/components/review/service.ts` — final quality round:
  comment length cap (2,000), trimming/normalization to `NULL` history
  comments, `MAX_COMMENT_LENGTH` export
- `backend/tests/review.{unit,api}.test.ts` — final quality round:
  normalization/limit cases + concurrency proof
- `backend/package.json` — `test:integration` script
- `backend/tsconfig.json` — include `integration/` so typecheck covers it
- `README.md` — document how to run the integration test

No Tasks 1–5 code, tests, migrations or event types were changed; the
shared `EventMap` contract was not modified; existing tests were not
weakened.

## 6. Tests and actual results

| Check | Result |
|-------|--------|
| TypeScript typecheck | ✅ clean, 0 errors |
| Review tests | ✅ **70/70** (34 unit + 36 API) |
| **Full backend suite** | ✅ **13 suites, 367/367 passed** (351 pre-existing + 16 quality-round new — Tasks 1–5 untouched and green) |
| Build (`tsc -p tsconfig.build.json`)` | ✅ clean |
| Concurrency test stability (in-memory) | ✅ **5/5** consecutive runs passed |
| **PostgreSQL integration test** | ✅ **6/6** consecutive runs passed (`npm run test:integration`) |
| Integration-test cleanup | ✅ 0 leftover `itest-%` users, 0 leftover `ITest Program%` applications; original 7 applications intact |

**Unit** (`review.unit.test.ts`, mocked Application Management ports +
real EventBus): all three decision→status mappings with comment/actor
passed through; comment optional for approve (event comment `''`); exact
§4.1 payload assertion (`userId` = student, `decidedBy` = registrar,
`decidedAt` ISO); **no event** on `changeStatus` failure, on
non-`submitted` (incl. `payment_pending`), on 404, and on any 400; 409 for
each non-submitted status (5 cases); 400 for 6 invalid decisions, missing
return comment, whitespace return comment, 3 non-string comments; `getById`
404 propagation; status-code assertions (400/409); **quality round:**
trimming before store/publish, whitespace-only → `changeStatus(…, undefined)`
+ event `''`, omitted reject → same, exactly-2,000 accepted (boundary),
2,001 → 400 for approve and return (limit applied to the trimmed value),
`MAX_COMMENT_LENGTH === 2000`.

**API** (`review.api.test.ts`, real app + real state machine + real
EventBus + in-memory repository): approve/reject/return → 200 with correct
status **and** history row (`from/to/action/actor_id/comment`); approve
without comment → history `comment: null`; forged body fields ignored
(actor 9 from token); student ×3 decisions → 403 (no history, no event);
401 unauthenticated; 400 for 4 invalid decisions, missing body, missing /
whitespace return comment, non-string comment, bad path id; 409 for 5
wrong statuses + repeated decision (second event suppressed, single
history row); 404 nonexistent; exact `review.decided` payload with valid
ISO `decidedAt`; no event on 400/403; **quality round:** trimmed comment
in history + event, whitespace-only approve → history `NULL` + event `''`,
omitted reject → history `NULL`, 2,000-char boundary accepted, 2,001 →
400 (no history, no event), and the **concurrency proof**: two
simultaneous conflicting decisions (`Promise.all`, approve vs reject) →
exactly `[200, 409]`, **one** history transition, **one** `review.decided`
event, whose decision/action/`to_status` match the winner.

### Live verification (server + PostgreSQL `scd-db`)

Real flow: student login → 4 applications created → 3 submitted (real
`submit` route), 1 left draft. Registrar login → decision matrix:

| Check | Result |
|-------|--------|
| approve / reject / return | **200** each; status `approved` / `rejected` / `needs_adjustment` |
| history (via `GET /:id/history`, PostgreSQL) | `submitted→approved action=approve actor=9 comment='Documents complete'`; `→rejected action=reject actor=9 comment='Transcript illegible'`; `→needs_adjustment action=return actor=9 comment='Fix program choice'` |
| return without comment | **400** |
| invalid decision (`delete`) | **400** |
| draft application | **409** |
| re-decide the approved application | **409** |
| nonexistent id 999 / `abc` | **404 / 400** |
| student decision attempt | **403** |
| no token | **401** |

Server stopped afterwards (`taskkill`); **port 4000 free**; temporary
tokens removed. Synthetic rows remain in the local dev database (apps 4–7
in their final statuses, Task 5 accounts) as allowed test data.

### PostgreSQL concurrency integration test (real DB, real HTTP)

**Run it:** `docker compose up -d db` then
`npm run test:integration --prefix backend` (separate Jest config
`jest.integration.config.js`; `npm test` stays database-free).

The test (`backend/integration/review-concurrency.test.ts`) uses the real
`scd-db` container, real Application Management repository/`changeStatus`
(conditional `UPDATE … WHERE id AND status = fromStatus` in one
transaction), the real Express routes and the real EventBus — no mocks,
no in-memory repository.

Isolation: one unique registrar (direct `INSERT`, unique `itest-registrar-<runid>@test.local`
email, synthetic bcrypt hash), one student + application created through
the actual API (`register`, `login`, `POST /api/applications`,
`POST /:id/submit`), all keyed by a per-run `runId`. `afterAll`
unsubscribes the listener and deletes **only** those rows (application
first, then users — `student_id` is `ON DELETE RESTRICT`) and closes the
pool, running even if the test fails.

Actual results (6 consecutive runs against `scd-db`, all identical):

| Assertion | Result |
|-----------|--------|
| Concurrent approve vs reject via `Promise.all` on `POST /api/applications/:id/review` | ✅ exactly **[200, 409]** every run |
| Final application status | ✅ winner's status only (`approved` or `rejected`) |
| History rows | ✅ baseline + exactly **1** new row (`from_status='submitted'`, winner's `to_status`/`action`, `actor_id`=registrar, comment = winner's) |
| `review.decided` events | ✅ exactly **1**, payload matches the winner (`applicationId`, `userId`, `decision`, `comment`, `decidedBy`, ISO `decidedAt`) |
| Leftover rows after cleanup | ✅ 0 users, 0 applications matching the run's unique identifiers |

## 7. Remaining limitations

- **No Notification subscriber yet** — `review.decided` currently has no
  live subscriber (Notification is Task 8); publish behavior is verified
  by tests only.
- The 2,000-character cap is enforced in the service layer (the only layer
  that validates comments); a production deployment would additionally
  cap the JSON request body at the HTTP layer (Express's default 100 kb
  already bounds it in practice).
- ~~The concurrency test proves the guarantee against the in-memory
  repository~~ — now also verified end-to-end against **real
  PostgreSQL** by `backend/integration/review-concurrency.test.ts`
  (real conditional UPDATE + transaction, real routes, real EventBus,
  6/6 runs). The in-memory API test remains as a fast, database-free
  check; the production guard is still the same SQL — no new locking
  mechanism was introduced.
- The `submitted`-only precondition duplicates no transition-table logic
  but does read the current status before `changeStatus` — the second
  read is protected by the optimistic lock inside `changeStatus`.
- Live event observation wasn't possible without a subscriber; covered
  by unit/API tests with the real EventBus instead.
- **Nothing committed or pushed**; Payment, Notification, Report,
  frontend and OpenAPI deliberately not started.
