
## Assistant

I've inspected the assignment requirements (AGENTS.md), `docs/ARCHITECTURE.md` (§2.2/§2.7/§4/§5/§10), `docs/IMPLEMENTATION_PLAN.md`, the schema, the Application component's `getReportRows` port, Auth middleware, existing test patterns, and confirmed the working tree is clean on `task/08-notification` at `031eb50`. Here is the Task 9 plan — no files modified.

# Task 9 — Report Management Implementation Plan

## 1. Assignment requirements (exact)

- AGENTS.md requirement 6: **"Application-status reports (filterable by status and date range)."**
- Reusable **Report Management** component (requirement 7), registrar role only, ExcelJS as the chosen reporting library (approved technology; no paid services).
- ARCHITECTURE §2.7 fixes the provided interface:
  - `GET /api/reports/applications.xlsx?status=&fromDate=&toDate=` — Excel export
  - `GET /api/reports/summary?status=&fromDate=&toDate=` — counts by status (same filters)
- ARCHITECTURE §2.7 fixes the required interface: `o-Auth` (`verifyToken`, `requireRole("registrar")`) + `o-Applications` (`getReportRows(filters)`) — **no direct SQL on `applications`**.
- No separate original assignment file exists in the repo (checked for PDF/DOCX/assignment files); the requirements above are authoritative.
- Implementation plan Task 9 exit: unit tests (filters forwarded, row counts, role gate) + download route test green.

## 2. Report types, filters, fields, roles

| Endpoint | Output | Filters | Role |
|---|---|---|---|
| `GET /api/reports/applications.xlsx` | `.xlsx` workbook, full filtered result | `status`, `fromDate`, `toDate` (all optional) | registrar only (students → 403, no token → 401) |
| `GET /api/reports/summary` | JSON counts | same | registrar only |

**Workbook columns** (all fields the read port returns — `ApplicationRow`): `ID`, `Student ID`, `Program Name`, `Status`, `Submitted At`, `Created At`, `Updated At`. Dates written as ISO strings (`submitted_at` empty when null). Header row bold, frozen, autofilter, sensible widths; sheet name `Applications`; empty result = header row only.

**Summary shape:** `{ total: number, byStatus: { draft, submitted, needs_adjustment, approved, rejected, payment_pending, registered } }` — all 7 statuses always present (zeros included), `total` = sum. Counts are computed by aggregating the `getReportRows()` result (no new port).

**Filter semantics** (already implemented in Applications): `status` must be one of the 7 persistent statuses; `fromDate`/`toDate` are inclusive bounds on **`created_at`**; date-only values expand to the full UTC day (`T00:00:00.000Z` … `T23:59:59.999Z`); `fromDate > toDate` → 400. Reports forwards raw query strings to the port so validation stays in one place (Applications).

**Roles:** `registrar` only (assignment: registrar sees all data + reports). `authenticate` + `requireRole('registrar')`.

## 3. Existing Application ports to reuse

- **`getReportRows(filters: { status?, fromDate?, toDate? })`** — already implemented and tested (`applications/service.ts:283`, `repository.ts:163`; validates status/date, throws `AppError(400)`; returns `ApplicationRow[]` ordered `created_at ASC, id ASC`). Exported from `applications/index.ts` along with the `ReportFilters`, `ApplicationRow`, `ApplicationStatus` types. **No new Applications port is needed.**
- Do not call `getById`/`listAll`/`listByStudent` — reports must go through the report read port only.
- Do not query `applications`/`application_status_history`/`users` directly.

## 4. Schema / migrations

**None.** Migration 001 explicitly states Report Management owns no table; data comes through `getReportRows()`. No schema change, no migration 005, no backfill.

## 5. API endpoints, validation, authorization, pagination

- **Query validation (routes layer):** read only `status`, `fromDate`, `toDate`; ignore all other params; empty string ⇒ treated as absent; array/object values (`?status=a&status=b`) ⇒ 400; unknown status/date format/range ⇒ 400 from the Applications port (single source of truth). `status` is passed as a string cast to `ApplicationStatus` with a comment that the port validates it (avoids duplicating the enum check).
- **Authorization:** `authenticate` (401) + `requireRole('registrar')` (403 for students) on **both** endpoints — same middleware pattern as review/payments.
- **Errors:** via `asyncHandler` → central `errorHandler` (JSON `{ error }` shape as elsewhere).
- **Excel response:** `200`, `Content-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet`, `Content-Disposition: attachment; filename="applications-report.xlsx"` (fixed, server-generated — no header injection), `Content-Length`. `workbook.xlsx.writeBuffer()` → `res.send(buffer)`.
- **Pagination: not applicable / out of scope.** The plan explicitly states "no charts, no pagination" for the report surface; one endpoint is a full filtered export, the other is an aggregate. No `page`/`limit` params. (Documented as a deliberate scope decision; if a paginated JSON list is later required, it would be a new endpoint, not these two.)

## 6. ExcelJS

- **Not currently installed** — `package.json`/`package-lock.json` have no `exceljs` (verified). Task 9 adds it: `npm install exceljs` (production dependency; approved by AGENTS/ARCHITECTURE §11; pure in-process, no paid/external service). ExcelJS ships its own TypeScript types — no `@types` package.
- Workbook builder is a pure function `buildApplicationsWorkbook(rows): Promise<Buffer>` in `excel.ts`, so unit tests can build and re-parse it with `ExcelJS.Workbook.xlsx.load(buffer)` without HTTP.
- Security notes: user-controlled `program_name` is written as a string value (ExcelJS does not treat strings as formulas — no formula injection); filename is fixed.

## 7. Component interfaces and boundaries

New component `backend/src/components/reports/` (no table, no EventBus):

| File | Responsibility |
|---|---|
| `types.ts` | `ReportQuery` (raw optional strings), `SummaryReport` (`{ total, byStatus }`), canonical status list for summary initialization |
| `service.ts` | `getRows(query)` → forwards to `applications.getReportRows()`; `getSummary(query)` → aggregates rows; `getWorkbook(query)` → rows → buffer |
| `excel.ts` | `buildApplicationsWorkbook(rows)` (pure ExcelJS construction) |
| `routes.ts` | two GET routes, query parsing/validation, `authenticate` + `requireRole('registrar')`, Excel headers |
| `index.ts` | ball: `reportsRouter` (+ service exports for tests/reuse) |

- **Provided:** `o-Reports` (router + internal functions).
- **Required:** `o-Auth` (`authenticate`, `requireRole` — middleware import, as all components do) and `o-Applications` (`getReportRows` via `../applications` index — the established direct-port import used by Review/Payment/Documents; no `app.ts` injection needed because it is a normal provided port, unlike Task 8's registrar-lookup special case).
- **Wiring:** `app.ts` adds `import { reportsRouter } from './components/reports'` + `app.use(reportsRouter)`.
- **Dependency direction:** Reports → Applications (one-way; Applications never imports Reports) — matches ARCHITECTURE §5, no cycle.

## 8. Tests

**Unit — `backend/tests/reports.unit.test.ts`** (mock `../src/components/applications/repository`, so the REAL Applications validation runs; no PG):
- filters forwarded exactly to the repository (`{}`, status only, dates only, all three; date-only expansion to UTC day bounds)
- invalid status / invalid date / `fromDate > toDate` → 400 `AppError` (propagated from the real port)
- summary: all 7 statuses present, zeros for absent, `total` = rows; status-filtered summary counts only that status
- workbook: sheet name, exact header row, data rows map all 7 fields, ISO dates, null `submitted_at` → empty cell, empty rows → header only; re-parsed via `ExcelJS.xlsx.load`

**API — `backend/tests/reports.api.test.ts`** (real `createApp()` with reports router + mocked applications repository; no PG):
- 401 without token, **403 for student** on both endpoints, 200 for registrar
- xlsx: status 200, correct `Content-Type`/`Content-Disposition`, body parses as a workbook with expected rows (buffer captured via a custom supertest parser)
- summary: expected shape/counts; filters forwarded (captured repository args include expanded date bounds)
- empty-string params ignored; array param → 400; invalid status/date/range → 400
- empty result → header-only workbook and all-zero summary

**Integration — `backend/integration/report.test.ts`** (real `scd-db`, real `createApp()`, real ports/repository):
- create registrar (direct insert, synthetic bcrypt) + student (API), logins
- create applications in distinct statuses via the real API: `draft`, `submitted`, `rejected` (review), `approved` (review); capture `t0`/`t1` around creation
- summary with `fromDate=t0&toDate=t1`: `byStatus` for our statuses `>=` our counts, `total === sum(byStatus)` (parallel integration files share the DB — membership/`>=` assertions only, never exact global totals)
- xlsx with `status=draft` + window: our draft row present with correct fields, our submitted row absent; `status=submitted` export shows the inverse; headers asserted
- real 401/403 checks; cleanup of notifications by `application_id`/`user_id`, then applications (history cascades), then users; `closePool()` in `finally`

**Regression:** full ordinary suite (currently 18 suites / 489 tests) and full integration (4 suites / 21 tests) must stay green.

## 9. Documentation + deferred OpenAPI

- **New** `docs/reports/TASK-09-REPORT-MANAGEMENT.md` — responsibilities, endpoint contracts, workbook columns, summary shape, filter semantics, test results (actual).
- **`docs/IMPLEMENTATION_PLAN.md`** — update the Task 4 **deferred OpenAPI** status note: add the two report endpoints to the remaining contract work (currently it lists only notification endpoints).
- **`docs/ARCHITECTURE.md`** — small clarifications in §2.7 (summary response shape, workbook columns, "no pagination" scope note) and §10 Reports test row (summary/Excel coverage). No structural changes.
- **`README.md`** — add the two report endpoints to the API list (registrar-only, filters); leave the stale "Status" paragraph unless you want it refreshed.
- **OpenAPI remains deferred** (no `docs/openapi.yaml`); this task records the report endpoints explicitly in the plan/report rather than silently leaving them undocumented.

## Proposed files

**Created:** `backend/src/components/reports/{types,service,excel,routes,index}.ts`, `backend/tests/reports.unit.test.ts`, `backend/tests/reports.api.test.ts`, `backend/integration/report.test.ts`, `docs/reports/TASK-09-REPORT-MANAGEMENT.md`

**Modified:** `backend/package.json` + `backend/package-lock.json` (exceljs), `backend/src/app.ts` (mount router), `docs/IMPLEMENTATION_PLAN.md`, `docs/ARCHITECTURE.md`, `README.md`

**Untouched:** schema/migrations, Applications/Review/Auth/Payments/Notifications logic, `EventMap`.

## Implementation sequence

1. Create branch `task/09-report-management`; `npm install exceljs` (verify bundled types)
2. `types.ts` → `excel.ts` (pure builder) → `service.ts` (port forwarding + summary) → `routes.ts` → `index.ts`
3. Mount `reportsRouter` in `app.ts`
4. `reports.unit.test.ts` → run; `reports.api.test.ts` → run
5. `reports.integration.test.ts` → run against `scd-db`
6. Docs (report, plan deferral note, architecture clarifications, README endpoints)
7. Full verification; report actual results; **no commit** unless instructed

## Verification commands

```bash
cd backend
npm install exceljs
npx tsc --noEmit -p tsconfig.json
npx jest
npm run test:integration        # scd-db up; no new migration required
npm run build
docker exec scd-db psql -U scd -d scd_db -tc "SELECT version FROM schema_migrations"  # unchanged (001–004)
```

## Missing information / risks

- **Report columns ambiguity:** the assignment mandates only status/date filtering; no column list. Chosen: `ApplicationRow` fields only. **Student name/email are unavailable** without a cross-component read of Auth's `users` table (forbidden) or a new Applications port with a join — flagged; confirm if the grader expects names.
- **Date filter basis:** port filters on `created_at`, not `submitted_at`; documented explicitly.
- **ExcelJS is a new dependency** (approved by AGENTS) — lockfile change; first install needs registry access.
- **Summary aggregation in memory** (no new count port) — correct ownership-wise; fine at project scale, would need a SQL count port for large data.
- **Shared dev DB + parallel integration files** — assertions must be membership/`>=`-based, never exact global counts; cleanup touches notifications rows by `application_id` (test-only cleanup).
- **No pagination** by design (plan: "no charts, no pagination") — deliberate scope decision, not an omission.
- **OpenAPI still deferred** — recorded, not silently skipped.

---

## User

Review your Task 9 implementation plan and make these four corrections:

1. Resolve the integration-test filename inconsistency. Inspect the existing repository naming conventions and choose one consistent filename throughout the plan.
2. Clarify that Reports must pass filters to the existing Applications `getReportRows()` port. Applications remains the single owner of filter validation and date-range semantics. Reports must not duplicate validation logic.
3. Explicitly define the summary: all seven persistent statuses must always be included, even when their count is zero. `total` must equal the sum of all seven counts.
4. Confirm that the Excel workbook contains only the seven fields returned by the existing `ApplicationRow`. Do not add student names or query Auth's database tables.

Preserve all other approved design decisions. Do not modify project files or implement anything.

Return the complete corrected Task 9 plan, not just the changes.

---

## Assistant

**Tool: bash**

---

## Assistant

Read-only inspection confirmed the conventions: `backend/integration/` uses a **singular domain noun** (`notification.test.ts`, `payment-concurrency.test.ts`, `review-concurrency.test.ts`), while `backend/tests/` uses the **plural component name** (`notifications.unit.test.ts`, `notifications.api.test.ts`). The corrected plan uses `report.test.ts` consistently for integration. No files were modified.

# Task 9 — Report Management Implementation Plan (corrected)

## 1. Assignment requirements (exact)

- AGENTS.md requirement 6: **"Application-status reports (filterable by status and date range)."**
- Reusable **Report Management** component (requirement 7), registrar role only, ExcelJS as the chosen reporting library (approved technology; no paid services).
- ARCHITECTURE §2.7 fixes the provided interface:
  - `GET /api/reports/applications.xlsx?status=&fromDate=&toDate=` — Excel export
  - `GET /api/reports/summary?status=&fromDate=&toDate=` — counts by status (same filters)
- ARCHITECTURE §2.7 fixes the required interface: `o-Auth` (`verifyToken`, `requireRole("registrar")`) + `o-Applications` (`getReportRows(filters)`) — **no direct SQL on `applications`**.
- No separate original assignment file exists in the repo; the requirements above are authoritative.
- Implementation plan Task 9 exit: unit tests (filters forwarded, row counts, role gate) + download route test green.

## 2. Report types, filters, fields, roles

| Endpoint | Output | Filters | Role |
|---|---|---|---|
| `GET /api/reports/applications.xlsx` | `.xlsx` workbook, full filtered result | `status`, `fromDate`, `toDate` (all optional) | registrar only (students → 403, no token → 401) |
| `GET /api/reports/summary` | JSON counts | same | registrar only |

**Workbook contents — exactly the seven `ApplicationRow` fields** (nothing else): `ID`, `Student ID`, `Program Name`, `Status`, `Submitted At`, `Created At`, `Updated At`. Dates written as ISO strings (`submitted_at` empty when null). Header row bold, frozen, autofilter, sensible widths; sheet name `Applications`; empty result = header row only. **No student names/emails are included, and Reports never queries Auth's `users` table or any other component's tables** (the workbook is built solely from `getReportRows()` output).

**Filter ownership (correction 2):** Reports passes the raw filter values straight through to the existing Applications `getReportRows()` port. **Applications remains the single owner of filter validation and date-range semantics** — status-enum validation, date-format validation, `fromDate > toDate` rejection, and date-only → full-UTC-day expansion all happen inside the Applications port (`applications/service.ts:283`). Reports **must not duplicate any of that validation logic**; it only does transport-level query parsing (§5) and forwards.

**Summary (correction 3):** `{ total, byStatus }` where `byStatus` **always contains all seven persistent statuses** — `draft`, `submitted`, `needs_adjustment`, `approved`, `rejected`, `payment_pending`, `registered` — each initialized to `0`, so zero-count statuses are always present. **`total` is defined as the sum of the seven counts** (equal to the number of rows returned by `getReportRows()`). No status is ever omitted.

## 3. Existing Application ports to reuse

- **`getReportRows(filters: { status?, fromDate?, toDate? })`** — already implemented and tested (`applications/service.ts:283`, `repository.ts:163`; validates status/date and throws `AppError(400)`; returns `ApplicationRow[]` ordered `created_at ASC, id ASC`). Exported from `applications/index.ts` with the `ReportFilters`, `ApplicationRow`, `ApplicationStatus` types. **No new Applications port is needed.**
- Do not call `getById`/`listAll`/`listByStudent` — reports use the report read port only.
- Do not query `applications`, `application_status_history`, or `users` directly.

## 4. Schema / migrations

**None.** Migration 001 explicitly states Report Management owns no table; data comes through `getReportRows()`. No schema change, no migration 005, no backfill.

## 5. API endpoints, validation, authorization, pagination

- **Query parsing (transport only, routes layer):** read only `status`, `fromDate`, `toDate`; ignore all other params; empty string ⇒ treated as absent; array/object values (`?status=a&status=b`) ⇒ 400. **No enum/date/range validation here** — raw values are forwarded to Applications, which owns all semantic validation and date expansion (correction 2). The `status` string is cast to `ApplicationStatus` only for TypeScript typing, with a comment that the port is the validator.
- **Authorization:** `authenticate` (401) + `requireRole('registrar')` (403 for students) on **both** endpoints — same middleware pattern as review/payments.
- **Errors:** via `asyncHandler` → central `errorHandler` (JSON `{ error }` shape as elsewhere); port `AppError(400)` propagates unchanged.
- **Excel response:** `200`, `Content-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet`, `Content-Disposition: attachment; filename="applications-report.xlsx"` (fixed, server-generated — no header injection), `Content-Length`. `workbook.xlsx.writeBuffer()` → `res.send(buffer)`.
- **Pagination: not applicable / out of scope.** The plan explicitly states "no charts, no pagination" for the report surface; one endpoint is a full filtered export, the other is an aggregate. No `page`/`limit` params. Documented as a deliberate scope decision.

## 6. ExcelJS

- **Not currently installed** — `package.json`/`package-lock.json` have no `exceljs` (verified). Task 9 adds it: `npm install exceljs` (production dependency; approved by AGENTS/ARCHITECTURE §11; pure in-process, no paid/external service). ExcelJS ships its own TypeScript types — no `@types` package.
- Workbook builder is a pure function `buildApplicationsWorkbook(rows): Promise<Buffer>` in `excel.ts`, so unit tests can build and re-parse it with `ExcelJS.Workbook.xlsx.load(buffer)` without HTTP.
- Security notes: user-controlled `program_name` is written as a string value (ExcelJS does not treat strings as formulas — no formula injection); filename is fixed.

## 7. Component interfaces and boundaries

New component `backend/src/components/reports/` (no table, no EventBus):

| File | Responsibility |
|---|---|
| `types.ts` | `ReportQuery` (raw optional strings), `SummaryReport` (`{ total, byStatus }`), canonical 7-status list used to initialize `byStatus` |
| `service.ts` | `getRows(query)` → forwards to `applications.getReportRows()` (no re-validation); `getSummary(query)` → aggregates rows into all-seven-status counts; `getWorkbook(query)` → rows → buffer |
| `excel.ts` | `buildApplicationsWorkbook(rows)` (pure ExcelJS construction, exactly the seven `ApplicationRow` fields) |
| `routes.ts` | two GET routes, transport-level query parsing, `authenticate` + `requireRole('registrar')`, Excel headers |
| `index.ts` | ball: `reportsRouter` (+ service exports for tests/reuse) |

- **Provided:** `o-Reports` (router + internal functions).
- **Required:** `o-Auth` (`authenticate`, `requireRole` — middleware import, as all components do) and `o-Applications` (`getReportRows` via `../applications` index — the established direct-port import used by Review/Payment/Documents; no `app.ts` injection needed because it is a normal provided port, unlike Task 8's registrar-lookup special case).
- **Wiring:** `app.ts` adds `import { reportsRouter } from './components/reports'` + `app.use(reportsRouter)`.
- **Dependency direction:** Reports → Applications (one-way; Applications never imports Reports) — matches ARCHITECTURE §5, no cycle.

## 8. Tests

**Unit — `backend/tests/reports.unit.test.ts`** (mock `../src/components/applications/repository`, so the REAL Applications validation runs; no PG):
- filters forwarded exactly to the repository (`{}`, status only, dates only, all three; date-only expansion to UTC day bounds — proven to be done by the Applications port, not Reports)
- invalid status / invalid date / `fromDate > toDate` → 400 `AppError` (propagated from the real port, demonstrating Reports does not duplicate validation)
- summary: all 7 statuses present (zeros included), `total` equals the sum of the seven counts; status-filtered summary counts only that status
- workbook: sheet name, exact header row (seven fields only), data rows map all seven `ApplicationRow` fields, ISO dates, null `submitted_at` → empty cell, empty rows → header only; re-parsed via `ExcelJS.xlsx.load`

**API — `backend/tests/reports.api.test.ts`** (real `createApp()` with reports router + mocked applications repository; no PG):
- 401 without token, **403 for student** on both endpoints, 200 for registrar
- xlsx: status 200, correct `Content-Type`/`Content-Disposition`, body parses as a workbook with expected rows (buffer captured via a custom supertest parser); header contains exactly the seven fields
- summary: expected shape with all seven statuses and `total === sum`; filters forwarded (captured repository args include expanded date bounds)
- empty-string params ignored; array param → 400; invalid status/date/range → 400
- empty result → header-only workbook and all-zero summary (seven zero counts, `total: 0`)

**Integration — `backend/integration/report.test.ts`** (filename consistent with the singular-noun convention; real `scd-db`, real `createApp()`, real ports/repository):
- create registrar (direct insert, synthetic bcrypt) + student (API), logins
- create applications in distinct statuses via the real API: `draft`, `submitted`, `rejected` (review), `approved` (review); capture `t0`/`t1` around creation
- summary with `fromDate=t0&toDate=t1`: our statuses' counts `>=` our counts, all seven keys present, `total === sum(byStatus)` (parallel integration files share the DB — membership/`>=` assertions only, never exact global totals)
- xlsx with `status=draft` + window: our draft row present with correct fields, our submitted row absent; `status=submitted` export shows the inverse; headers asserted (seven fields only)
- real 401/403 checks; cleanup of notifications by `application_id`/`user_id`, then applications (history cascades), then users; `closePool()` in `finally`

**Regression:** full ordinary suite (currently 18 suites / 489 tests) and full integration (4 suites / 21 tests) must stay green.

## 9. Documentation + deferred OpenAPI

- **New** `docs/reports/TASK-09-REPORT-MANAGEMENT.md` — responsibilities, endpoint contracts, workbook columns (seven fields), summary shape (all seven statuses), filter ownership (Applications validates), test results (actual).
- **`docs/IMPLEMENTATION_PLAN.md`** — update the Task 4 **deferred OpenAPI** status note: add the two report endpoints to the remaining contract work (currently it lists only notification endpoints).
- **`docs/ARCHITECTURE.md`** — small clarifications in §2.7 (summary response shape with all seven statuses, workbook columns, "no pagination" scope note) and §10 Reports test row (summary/Excel coverage). No structural changes.
- **`README.md`** — add the two report endpoints to the API list (registrar-only, filters); leave the stale "Status" paragraph unless you want it refreshed.
- **OpenAPI remains deferred** (no `docs/openapi.yaml`); this task records the report endpoints explicitly in the plan/report rather than silently leaving them undocumented.

## Proposed files

**Created:** `backend/src/components/reports/{types,service,excel,routes,index}.ts`, `backend/tests/reports.unit.test.ts`, `backend/tests/reports.api.test.ts`, `backend/integration/report.test.ts`, `docs/reports/TASK-09-REPORT-MANAGEMENT.md`

**Modified:** `backend/package.json` + `backend/package-lock.json` (exceljs), `backend/src/app.ts` (mount router), `docs/IMPLEMENTATION_PLAN.md`, `docs/ARCHITECTURE.md`, `README.md`

**Untouched:** schema/migrations, Applications/Review/Auth/Payments/Notifications logic, `EventMap`.

## Implementation sequence

1. Create branch `task/09-report-management`; `npm install exceljs` (verify bundled types)
2. `types.ts` → `excel.ts` (pure builder) → `service.ts` (port forwarding + summary) → `routes.ts` → `index.ts`
3. Mount `reportsRouter` in `app.ts`
4. `reports.unit.test.ts` → run; `reports.api.test.ts` → run
5. `backend/integration/report.test.ts` → run against `scd-db`
6. Docs (report, plan deferral note, architecture clarifications, README endpoints)
7. Full verification; report actual results; **no commit** unless instructed

## Verification commands

```bash
cd backend
npm install exceljs
npx tsc --noEmit -p tsconfig.json
npx jest
npm run test:integration        # scd-db up; no new migration required
npm run build
docker exec scd-db psql -U scd -d scd_db -tc "SELECT version FROM schema_migrations"  # unchanged (001–004)
```

## Missing information / risks

- **Report columns ambiguity:** the assignment mandates only status/date filtering; no column list. Chosen: **exactly the seven `ApplicationRow` fields**. **Student names/emails are deliberately excluded** — obtaining them would require querying Auth's `users` table (forbidden) or adding a new Applications port with a join. Flagged for confirmation only if the grader expects names; current plan does not.
- **Date filter basis:** the port filters on `created_at`, not `submitted_at`; documented explicitly.
- **ExcelJS is a new dependency** (approved by AGENTS) — lockfile change; first install needs registry access.
- **Summary aggregation in memory** (no new count port) — correct ownership-wise; fine at project scale, would need a SQL count port for large data.
- **Shared dev DB + parallel integration files** — assertions must be membership/`>=`-based, never exact global counts; cleanup touches notifications rows by `application_id` (test-only cleanup).
- **No pagination** by design (plan: "no charts, no pagination") — deliberate scope decision, not an omission.
- **OpenAPI still deferred** — recorded, not silently skipped.

---

## User

save this in docs as "Task_9_implementation_plan"

---

## Assistant

I can't create the file while plan mode is active — it's strictly read-only. No files were changed.

**Pending action once you approve plan mode:** create `docs/Task_9_implementation_plan.md` containing the full corrected Task 9 plan (verbatim from my previous message: all four corrections integrated, no other changes).

Confirm the path/name and approve exiting plan mode, and I'll write it.

---
