# Task 12 — Registrar Frontend

**Branch:** `task/12-registrar-frontend` (base: `43de673`, Task 11 HEAD)
**Date:** 2026-12-21
**Scope:** registrar-facing frontend only — role plumbing, review queue,
decision form with inline confirmation, read-only detail views, live-filtered
reports with Excel download, role-aware notifications and guards. No backend,
migration, dependency, OpenAPI or Docker changes.

## 1. Architecture and files

Same stack as Task 11: React 18 + TypeScript + the existing Vite setup, **no
new dependencies** (only `react`/`react-dom` already present), no router
library, no state library, no test framework — React state/context and the
existing stylesheet.

```
frontend/src/
  router.ts                   + registrar routes, isRouteAllowed, homeForRole
  auth/AuthContext.tsx        + both-role login/boot, role-home nav, resetUnreadCount()
  App.tsx                     + role guards, registrar pages, key={route.id} remount
  components/AppShell.tsx     + registrar nav (Review queue / Reports / Notifications)
  components/StatusTally.tsx  NEW — clickable + static status tallies
  components/ReviewPanel.tsx  NEW — decision form, client validation, confirm step
  pages/RegistrarQueuePage.tsx          NEW
  pages/RegistrarApplicationDetailPage.tsx  NEW
  pages/RegistrarReportsPage.tsx        NEW
  api/review.ts               NEW — reviewApplication (approve/return/reject)
  api/reports.ts              NEW — getReportSummary, downloadApplicationsReport
  download.ts                 NEW — saveBlob (refactored out of DocumentPanel)
  history.ts                  NEW — latestComment shared by student/registrar detail
  components/{HistoryTimeline,PaymentPanel,DocumentPanel,StatusBadge}.tsx
                              + role labels, readOnly payment, STATUS_ORDER
  pages/{LoginPage,NotificationsPage,ApplicationDetailPage}.tsx + shared tweaks
  hooks/unreadCount.ts        + resetUnreadCount on logout
  index.css                   + tally / decision / report styles
```

Routes: `#/registrar`, `#/registrar/applications/:id`, `#/registrar/reports`
plus the existing student routes. Guards: `isRouteAllowed` sends students
away from `#/registrar…` (to `#/applications`) and registrars away from
`#/applications…` (to `#/registrar`); `homeForRole` picks the post-login
destination; unknown routes still hit the not-found state.

## 2. Features

1. **Review queue** (`#/registrar`) — status tally derived from the full
   list (counts are client-side, no extra endpoint); clicking a tally cell
   filters, default filter is `submitted`; rows show `Student #id` only —
   no names or emails anywhere; "All" shows drafts too.
2. **Decision form** — approve / return-for-adjustment / reject radios in a
   fieldset; comment textarea (max 2000, client mirror of the backend rules);
   submit is disabled until a decision is chosen; inline confirmation states
   the consequence of each decision ("…asked to edit and resubmit", "…then
   pay the registration fee", "This is final…"); the panel stays busy after
   success so a decision cannot fire twice; 409 conflicts surface as a stale
   notice with a refresh hint.
3. **Detail page** — registrar status notices, `Student #id` meta, shared
   history timeline with role-aware actor labels ("Student" / "You" for the
   acting registrar), shared payment panel in **read-only** mode (no pay /
   simulate buttons, empty-state note), document panel **without** upload
   controls, back link to the queue.
4. **Reports** (`#/registrar/reports`) — summary via the shared StatusTally
   (total === sum of the 7 statuses invariant), status filter and
   created-from/to date filters applied **live on change**; reversed date
   ranges show an inline client hint and disable the download; "Clear
   filters" resets everything; the Excel download uses the current filters,
   saves via `saveBlob` with the server-provided filename
   (`applications-report.xlsx`).
5. **Notifications** — same list as students, with a registrar-specific
   empty hint and deep links to `#/registrar/applications/:id`; unread badge
   shared across the app; logout resets the badge.
6. **Role plumbing** — login accepts both roles; role-home navigation;
   cross-role routes redirect; session expiry handling unchanged (real 401
   → cleared session + expiry notice).

## 3. Decisions confirmed before implementation

- Registrar home = the review queue with the status tally as filter (no
  separate dashboard).
- Queue shows **all** rows including drafts; default filter `submitted`.
- Inline confirmation with consequence copy for all three decisions.
- Report filters apply live on change; Clear resets; download uses current
  filters.
- Report date labels are "Created from/to" (UTC day boundaries).
- Branch from `43de673`; health endpoint excluded from the typed contract
  check (22 typed operations checked).

## 4. Verification results (actually executed)

| # | Check | Result |
|---|---|---|
| 1 | `npm run build --prefix frontend` (`tsc --noEmit` strict + `vite build`) after every phase | **PASS** (final: 60 modules, CSS 12.77 kB, JS 185.94 kB) |
| 2 | `git diff --check` | **PASS** (no whitespace errors) |
| 3 | Static contract cross-check vs `docs/openapi.yaml` (temp script) | **PASS — ALL CHECKS PASSED** (22 typed operations; request/response envelopes + DTO fields match the spec) |
| 4 | `npm test --prefix backend` (ordinary suite) | **PASS 523/523** (21 suites) |
| 5 | `npm run test:integration --prefix backend` (real-PostgreSQL suites) | **PASS 31/31** with `--maxWorkers=2` — **11 of 12 green full-suite runs** across the two verification sessions (the single failure: `notification.test.ts` list `< 2` at line 268, cascading from the same fire-and-forget fan-out `waitFor` used at line 157). With default workers the `review-payment-flow` journey A intermittently fails at its own `waitFor` (`Timed out waiting for: student application.submitted notification`, deadline 5 s at line 68); evidence: default workers ≈4 pass/4 fail, `--maxWorkers=2` ≈92 % green, affected suites alone → 4/4 and 3/3. **Shared root cause: the submit handler runs after the response (fire-and-forget) and occasionally exceeds the 5 s `waitFor` deadline under parallel jest workers — pre-existing/environmental; no backend files were touched by this task** |
| 6 | Live API journey vs running backend + PostgreSQL (temp script `api-journey.mjs`) | **PASS 86/86** (full registrar workflow: review 400/409 rules, report filters + invariant, xlsx filename/columns, notifications, auth) |
| 7 | Live registrar UI journey through headless Edge, real CDP (Vite → proxy → Express → PostgreSQL; temp script `registrar-ui-journey.mjs`) | **PASS 34/34** (re-run after the Docker/db restart): registrar login → queue with tally + default submitted filter; `Student #id` rows; draft/All filters; detail read-only checks (no upload/pay controls); history "Student"/"You" labels; decision button disabled until a choice; empty-comment client error; confirmation copy for return/approve/reject; cancel works; return → Needs adjustment; approve → read-only payment panel with empty note; reject → final notice with comment; reports total === sum(7); status filter; reversed-range error + disabled download; Clear resets; Excel downloaded as `applications-report.xlsx`; unread badge from real fan-outs; mark-read decreases it; notification deep link opens the detail page; cross-role redirect; session expiry; **mobile 390×844 no horizontal overflow on queue/reports/detail**. Screenshots `40`–`59` (+`44a`) written and reviewed |
| 8 | Student portal regression journey (Task 11 flow re-run; step 3 superseded per plan — registrar login now opens the portal, then signs out) — temp script `student-ui-journey.mjs` | **PASS 21/21** (re-run after restart): live 401 login message with no session; registrar login → `#/registrar` + session stored; sign out clears session; register → success, no session; empty list → draft → UI upload → submit with confirmation → registrar return → adjustment notice with comment → resubmit → approve → Pay → simulate failure → retry → simulate success → **Registered** + receipt with tx id; badge > 0 → mark-read decreases it; student blocked from `#/registrar`; garbage session on boot → real 401 → cleared + expiry notice. Screenshots `10`–`27` reviewed |
| 9 | Backend/OpenAPI/migrations untouched | **PASS** — `git status` shows only `frontend/src` + `README.md` + this report; no `package.json`, no `docs/openapi.yaml` |
| 10 | Accessibility spot checks on the new UI (no new deps, so no axe run) | **PASS**: zero `<img>` / `dangerouslySetInnerHTML` anywhere in `frontend/src`; `StatusTally` renders a `role="group"` of toggle buttons with `aria-pressed`; decision form uses `fieldset`/`legend`; all error notices use `role="alert"`; all three report filters have paired `label htmlFor` + `id`; Task 12 CSS (index.css after line 860) introduces **no hex colors** — only the Task 11 token variables whose contrast was audited ≥4.5:1; queue/detail use heading + list + text-button semantics |

## 5. Files changed by this task

- **Modified (14):** `frontend/src/{App.tsx,router.ts,types.ts,index.css}`,
  `frontend/src/auth/AuthContext.tsx`, `frontend/src/components/{AppShell,DocumentPanel,HistoryTimeline,PaymentPanel,StatusBadge}.tsx`,
  `frontend/src/hooks/unreadCount.ts`,
  `frontend/src/pages/{ApplicationDetailPage,LoginPage,NotificationsPage}.tsx`
- **New (9):** `frontend/src/{download.ts,history.ts}`,
  `frontend/src/api/{review,reports}.ts`,
  `frontend/src/components/{ReviewPanel,StatusTally}.tsx`,
  `frontend/src/pages/{RegistrarQueuePage,RegistrarApplicationDetailPage,RegistrarReportsPage}.tsx`
- `README.md` — registrar-portal section, status updated
- `docs/reports/TASK-12-REGISTRAR-FRONTEND.md` — this file

No backend, migration, `package.json`, `docs/openapi.yaml` or Docker file was
modified. Nothing committed (awaiting approval).

**Session incident (found and fixed, 2026-12-21 re-verification):** the
tracked `.env.example` had been modified to contain the local seed
credentials (`SEED_REGISTRAR_EMAIL` / `SEED_REGISTRAR_PASSWORD` with a real
password). That violates the project rule "never hardcode a password" —
`.env.example` is a committed template and `.env` (gitignored) is the place
for local values. It was reverted to the empty template with
`git checkout -- .env.example`; the local `.env` was left untouched and the
seeded registrar still works.

## 6. Known limitations

- Integration suite can be flaky under parallel jest workers (row 5): the
  fire-and-forget submit handler occasionally misses the 5 s `waitFor`
  deadline (both observed sites: `review-payment-flow.test.ts:68` and
  `notification.test.ts:157→268`). Run with `--maxWorkers=2`, or re-run the
  affected suite alone — pre-existing suite behavior, no Task 12 code
  involved.
- No frontend unit-test framework was added (dependency floor); automated
  coverage is the backend suites (rows 4–5), the contract cross-check
  (row 3) and the live API/UI journeys (rows 6–8), whose scripts live
  outside the repository in the session temp directory.
- Report counts come from one summary response; filters are applied
  client-side to the fetched list — fine for this data volume, no pagination.
- Notification deep links assume the application still exists (a deleted
  application would 404 — the backend never deletes rows).
- `Student #id` only: the API does not expose applicant names/emails on the
  queue, and the UI does not invent them.
