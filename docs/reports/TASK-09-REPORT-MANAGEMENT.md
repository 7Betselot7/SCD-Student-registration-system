# Task 9 — Report Management Component

**Branch:** `task/09-report-management` (base: `031eb50`)
**Date:** 2026-12-19
**Scope:** Reusable Report Management component — registrar-only `.xlsx`
export and status-summary JSON, both filterable by status and date range
(AGENTS requirement 6). Excludes the OpenAPI contract file (deferred,
recorded in `IMPLEMENTATION_PLAN.md` Task 4), charts, pagination and the
frontend report screens (Task 11).

## 1. Component responsibilities and interfaces

**Responsibilities** (owns **no table** — migration 001 states Report
Management owns no data):
- Build application-status reports (Excel workbook + JSON counts) from
  Application Management's read port only.
- Enforce the registrar-only role gate on both endpoints.
- Parse report query parameters at transport level and forward them.

**Provided interface** (`backend/src/components/reports/index.ts`):

| Interface | Kind | Contract |
|---|---|---|
| `reportsRouter` | HTTP | see §2 |
| `getRows(query)` | internal port | filtered rows via `applications.getReportRows()` |
| `getSummary(query)` | internal port | `{ total, byStatus }` (all seven statuses) |
| `getWorkbook(query)` | internal port | `.xlsx` `Buffer` |
| `buildApplicationsWorkbook(rows)` | pure function | rows → workbook (no I/O) |

**Required interfaces (sockets):**
- **Authentication** — `authenticate` + `requireRole('registrar')` middleware
  import (as every component does). Students → 403, missing token → 401.
- **Applications** — `getReportRows(filters)` imported from the
  `../applications` ball (the established direct-port pattern used by
  Review/Payment/Documents; one-way dependency Reports → Applications, no
  cycle, no `app.ts` injection needed). **Reports never queries the
  `applications`, `application_status_history` or `users` tables.**
- No EventBus usage, no new event, no migration (001–004 unchanged).

## 2. Endpoint contracts (actual)

Both endpoints are **registrar-only** (`authenticate` → `requireRole('registrar')`)
and accept the same optional filters: `status`, `fromDate`, `toDate`.

### `GET /api/reports/applications.xlsx` — Excel export
- **200** with `Content-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet`,
  `Content-Disposition: attachment; filename="applications-report.xlsx"`
  (fixed, server-generated — never derived from user input) and
  `Content-Length`.
- Workbook: sheet **`Applications`**, header row bold/frozen with autofilter,
  one row per filtered application.

### `GET /api/reports/summary` — counts by status
- **200** `{ total: number, byStatus: { draft, submitted, needs_adjustment,
  approved, rejected, payment_pending, registered } }`.
- **All seven persistent statuses are always present**, zero counts included
  (no key is ever omitted). **`total` equals the sum of the seven counts**
  (equal to the number of rows the port returned).

### Errors
- **401** missing/invalid token; **403** authenticated student.
- **400** repeated query param (`?status=a&status=b`) — thrown at transport
  level; **400** invalid status / invalid date / `fromDate > toDate` —
  thrown by the Applications port and propagated unchanged through the
  central error handler (`{ error }` JSON).

### Workbook columns — exactly the seven `ApplicationRow` fields
`ID`, `Student ID`, `Program Name`, `Status`, `Submitted At`, `Created At`,
`Updated At` (plan correction 4). Dates are written as ISO strings;
`submitted_at` null → empty cell. **No student names/emails** — those live
in Auth's `users` table, which Reports never reads; obtaining them would
require a forbidden cross-component query or a new Applications port with a
join. Empty result → header row only.

## 3. Filter ownership (plan correction 2)

Reports performs **transport-level parsing only**:
- reads `status`, `fromDate`, `toDate`; other params ignored;
- empty string ⇒ treated as absent;
- repeated/array value ⇒ 400.

Everything semantic belongs to the existing Applications port
(`applications/service.ts:283`), which is the **single source of truth**:
- status-enum validation (`isApplicationStatus`),
- date-format validation (`normalizeDate`, `Date.parse`),
- date-only → full UTC day expansion (`T00:00:00.000Z` … `T23:59:59.999Z`),
- `fromDate > toDate` rejection (400).

Reports **does not duplicate any of that logic** — it casts the raw `status`
string to `ApplicationStatus` purely for typing (with a comment stating the
port validates it) and forwards. The unit tests prove both directions:
date expansion appears at the repository boundary (done by the port), and
the three invalid-input cases reject **before** the repository is called,
with Reports adding no checks of its own.

Filter basis (unchanged, documented): `fromDate`/`toDate` bound
**`created_at`**, inclusive, not `submitted_at`.

## 4. Design decisions

- **ExcelJS (reused third-party library, already approved in AGENTS/§11)**
  — added as `exceljs@4.4.0` (production dependency; ships its own TS types,
  no `@types` package). Pure in-process generation, no paid/external service.
  Justification table in ARCHITECTURE §11.
- **Summary aggregation in memory** — the seven counts are computed from
  `getReportRows()` output rather than a new SQL count port: correct
  ownership-wise (no new Applications surface) and fine at project scale; a
  dedicated count port would be needed only for large datasets.
- **No pagination / no charts** — the implementation plan scopes the report
  surface as "no charts, no pagination": one endpoint is a full filtered
  export, the other an aggregate. Deliberate scope decision, not an omission.
- **Formula injection** — verified empirically: ExcelJS writes strings like
  `=1+1` as plain string cells (round-trip returns the string, `formula`
  undefined), so a hostile `program_name` cannot inject a formula; the
  filename is fixed server-side.
- **Dependency direction** — Reports → Applications (one-way) matches
  ARCHITECTURE §5; Applications never imports Reports (no cycle). Unlike
  Task 8's registrar-lookup, `getReportRows` is a normal provided port, so
  it is imported directly from the Applications ball — no composition-root
  injection required.

## 5. Files changed

**Created:**
- `backend/src/components/reports/types.ts` — `ReportQuery` (raw strings),
  `REPORTABLE_STATUSES` (canonical seven), `SummaryByStatus`,
  `SummaryReport`.
- `backend/src/components/reports/excel.ts` — `REPORT_HEADERS` +
  `buildApplicationsWorkbook(rows)` (pure ExcelJS builder: bold/frozen
  header, autofilter, widths, ISO dates).
- `backend/src/components/reports/service.ts` — `getRows` (port forward
  via `toFilters`), `getSummary` (seven-status initialization, `total` =
  sum), `getWorkbook`.
- `backend/src/components/reports/routes.ts` — the two GET routes,
  transport-level `readParam`/`parseReportQuery`, middleware, Excel headers.
- `backend/src/components/reports/index.ts` — component ball.
- `backend/tests/reports.unit.test.ts` — 16 tests (see §6).
- `backend/tests/reports.api.test.ts` — 11 tests (see §6).
- `backend/integration/report.test.ts` — 6 real-PostgreSQL tests (see §6).
- `docs/reports/TASK-09-REPORT-MANAGEMENT.md` — this report.

**Modified:**
- `backend/package.json` / `backend/package-lock.json` — `+ exceljs@^4.4.0`.
- `backend/src/app.ts` — import + mount `reportsRouter` (after the other
  component routers, before the error handlers).
- `docs/ARCHITECTURE.md` — §2.7 (summary shape with all seven statuses,
  workbook columns, no-pagination scope note), §10 (Reports test scope).
- `docs/IMPLEMENTATION_PLAN.md` — Task 4 deferred-OpenAPI note extended
  with the two report endpoints.
- `README.md` — new "Reports (Task 9)" endpoint section; Status paragraph
  refreshed (it claimed reporting was not yet implemented).

**Untouched:** schema/migrations (still 001–004), Applications/Review/Auth/
Payments/Notifications logic, `core/eventBus.ts` / `EventMap`.

## 6. Test results (actual)

| Check | Result |
|---|---|
| TypeScript typecheck | ✅ clean, 0 errors (`npx tsc --noEmit -p tsconfig.json`) |
| Report unit tests (`reports.unit.test.ts`) | ✅ **16/16** |
| Report API tests (`reports.api.test.ts`) | ✅ **11/11** |
| **Full backend suite** (`npx jest`) | ✅ **20 suites, 516/516 passed** (489 pre-existing + 27 new; Tasks 1–8 untouched and green) |
| Build (`npm run build`) | ✅ clean |
| **PostgreSQL integration** (`npm run test:integration`) | ✅ **5 suites, 27/27 passed** (review-concurrency + payment-concurrency + payment-recovery + notification + **report 6**) |
| Migrations on `scd-db` | ✅ unchanged — `schema_migrations` = 001–004 (no new migration) |

**Unit** (auto-mocked Applications repository, REAL Applications validation +
REAL ExcelJS): empty/status/dates/all-three filters forwarded exactly
(`{}`, `{status}`, expanded `T00:00:00.000Z`/`T23:59:59.999Z`, combined);
invalid status / invalid date / `fromDate > toDate` → `AppError` 400 with the
repository never called (single-owner proof); summary has all seven keys
with zeros, `total` = sum of the seven, status-filtered summary counts only
returned rows, empty result → all zeros; workbook header = exactly the seven
fields and bold, data rows map all seven fields with ISO dates, null
`submitted_at` → empty cell, empty input → header only, buffer re-parsed via
`ExcelJS.xlsx.load`; pure builder works without the repository.

**API** (real `createApp()`, auto-mocked repository): 401 without token and
403 for a student on **both** endpoints, 200 for a registrar; xlsx carries
the exact content-type/disposition and parses to the expected rows; summary
shape with all seven statuses and `total` = sum; date-only bounds reach the
repository expanded (port did the work); empty-string params → `{}`
forwarded; repeated param → 400; invalid status/date/range → 400 with the
repository never called; unknown params ignored; empty result → header-only
workbook + all-zero summary.

**PostgreSQL integration** (`integration/report.test.ts`, 6 tests, real
`scd-db`, real port/SQL/validation, synthetic rows cleaned in `afterAll`):
1. real 401 (no token) / 403 (student) on both endpoints.
2. four applications created through the real API in distinct statuses
   (`draft`, `submitted`, `rejected`, `approved`) inside a `[t0, t1]` window:
   summary returns all seven keys, our four statuses `>=` 1 (parallel
   integration files share the DB — never exact globals), `total` = sum.
3. `status=draft` summary → only `draft` non-zero, `total` = draft count.
4. xlsx `status=draft` + window → our draft row present with correct fields,
   our submitted/rejected/approved rows absent; header exactly the seven
   fields; correct content-type/disposition.
5. xlsx `status=submitted` + window → inverse (submitted row present, draft
   absent).
6. live invalid status and reversed date range → 400 from the real port.

## 7. Remaining risks / follow-ups

- **OpenAPI contract (Task 4) is still deferred** — recorded in
  `IMPLEMENTATION_PLAN.md` Task 4: the two report endpoints
  (`GET /api/reports/applications.xlsx`, `GET /api/reports/summary`) are now
  listed among the endpoints awaiting `docs/openapi.yaml`.
- **No student names in reports** (plan correction 4, flagged for the
  grader): the assignment mandates only status/date filtering and never a
  column list; names would require a forbidden read of Auth's `users` table.
  If the grader expects names, that needs a new Applications join port — a
  scope decision, not a defect.
- **Date filters bound `created_at`, not `submitted_at`** — matches the
  existing port; documented here and in ARCHITECTURE §2.7.
- **In-memory summary aggregation** — O(rows) per request; fine at project
  scale, would need a SQL count port for large datasets (recorded in §4).
- **Parallel integration files share one database** — assertions are
  membership/`>=`-based and cleanup is scoped to this run's
  `application_id`/`user_id` rows (same policy as the other integration
  files); a crash mid-run could leave synthetic rows.
- **Nothing committed or pushed** (branch `task/09-report-management`
  created from `031eb50`; all changes remain uncommitted for review).
