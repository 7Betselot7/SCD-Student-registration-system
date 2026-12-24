# Task 11 — Student Frontend

**Branch:** `task/11-student-frontend` (base: `0232340`, Task 10 HEAD)
**Date:** 2026-12-21
**Scope:** student-facing frontend only — registration, login, JWT sessions,
drafts, document upload/download, submit/resubmit, status + history, mock
payment, notifications. Registrar screens belong to Task 12. No backend,
migration, dependency or contract changes.

## 1. Architecture and files

React 18 + TypeScript + the existing Vite setup. **No new dependencies**: no
router library (dependency-free hash routing), no state library, no CSS
framework — React state/context and one plain stylesheet, as planned.

```
frontend/src/
  types.ts                    DTOs mirroring docs/openapi.yaml exactly
  router.ts                   parseHash / navigate / useHashRoute (#/… routes)
  format.ts                   display-only formatters (dates, bytes, amounts)
  api/client.ts               ONE request layer: ApiError, bearer token,
                              multipart, blob download, centralized 401 logic
  api/{auth,applications,documents,payments,notifications}.ts
                              one module per backend component
  auth/AuthContext.tsx        session owner: boot restore, login/register,
                              logout, session-expired handler, role guard
  hooks/useResource.ts        abortable fetch-on-mount + reload
  hooks/unreadCount.ts        shared external store (useSyncExternalStore)
  components/                 AppShell, StatusBadge, StatusProgress,
                              HistoryTimeline, DocumentPanel, PaymentPanel,
                              ApplicationForm, Feedback
  pages/                      Login, Register, Applications, Detail, Notifications
  App.tsx                     AuthProvider → route guards → shell
  index.css                   design tokens + all styles (858 lines)
```

Routes: `#/login`, `#/register`, `#/applications`, `#/applications/:id`,
`#/notifications` (unknown → not-found state). Guards: guests can only reach
the two auth screens; authenticated users are bounced off them to the list.

**Visual direction** ("registry dossier"): ink `#12332C`, paper `#F3F5F0`,
brass accent `#9A6B1C`, semantic status tones; Palatino-family display type +
Segoe UI body (offline-safe, no web fonts); left-aligned 1040px shell; the
signature elements are the outlined status **stamps** and the 5-step
**progress rail** (Draft → Submitted → Review → Approved → Registered — a real
sequence, so numbered steps are justified). Loading/error/empty/success states
all have canonical renderings in `Feedback.tsx`.

## 2. Features

1. **Registration / login** — register creates a student and returns to the
   login page with a confirmation; only login establishes a session.
2. **JWT sessions** — token under versioned key `scd.session.v1`, validated
   against `GET /api/auth/me` on boot, restored after reload, cleared on
   logout or expiry.
3. **Drafts** — create from the list page, edit program name in place while
   `draft`/`needs_adjustment` (409s from the server surface as errors).
4. **Documents** — multipart upload (server re-validates type/size/content),
   list with size/date, authenticated blob download with original filename.
5. **Submit / resubmit** — inline confirmation step; wrong-state 409s shown;
   state-specific notices for submitted / needs-adjustment (registrar comment
   pulled from history) / rejected (final) / approved / payment / registered.
6. **Status & history** — stamp, progress rail, timeline with actor
   (You/Registrar/System) and comments.
7. **Mock payments** — initiate for `approved`, sandbox panel with
   simulate-success / simulate-failure / cancel, receipt for `registered`,
   payment history; amount/currency/tx ids always server-generated.
8. **Notifications** — list with unread emphasis, unread badge polled every
   30 s + on window focus (single shared store), per-item mark-as-read,
   refresh, deep links to the related application.

## 3. API integration

Every call goes through `api/client.ts` against the existing endpoints; the
backend's mixed casing is preserved (applications/history/documents
snake_case; auth user/payments/notifications camelCase) with **no
normalization layer**. Response envelopes are parsed exactly as declared in
`docs/openapi.yaml` (§5 has the automated cross-check).

## 4. Security decisions (mandatory corrections)

- **A — registration creates no session.** `POST /api/auth/register` returns
  `{ user }` only; the register page shows "Account created. Sign in to
  continue." and redirects to `#/login`. Nothing session-shaped is persisted
  from the registration response; a session exists only after
  `POST /api/auth/login` returns `{ token, user }`.
- **B — 401 handling is centralized and conditional.** The client attaches
  the bearer token only when one exists and only requests marked `auth: true`
  may trigger the session-expired path; login/register pass `auth: false`, so
  their (backend: 401 "Invalid email or password") failures render as form
  errors and never clear a session or redirect. Only a 401 on a request that
  actually sent a token clears the session, returns to `#/login` and shows
  "Your session has expired. Please sign in again."
- **C — token security.** Passwords are never stored (only the JWT, under
  `scd.session.v1`); token handling lives in `client.ts` + `AuthContext` only;
  the token is never logged nor placed in error messages; error rendering is
  React text nodes (no `dangerouslySetInnerHTML` anywhere). **Known
  limitation:** localStorage-backed JWTs are readable by any XSS-injected
  script — accepted for this project scope; mitigations are the dependency
  floor (no rich-text rendering, no user HTML), React's escaping, and
  short-lived tokens (8 h server TTL).
- **Role guard.** Non-student accounts are refused at login and at session
  restore (their token is never stored), so a registrar can never see the
  student portal's `GET /api/applications` view.

## 5. Verification results (actually executed)

| # | Check | Result |
|---|---|---|
| 1 | `npm run build --prefix frontend` (`tsc --noEmit` strict + `vite build`) after every phase | **PASS** (final: 0 errors; CSS 11.13 kB, JS 171.64 kB) |
| 2 | `git diff --check` after every phase | **PASS** (no whitespace errors) |
| 3 | Headless-Edge CDP smoke (real browser, no DB needed) — 7 checks | **PASS 7/7**: login renders; register renders via hash route; failed registration → error notice, **no session**, no redirect; guest guard `#/applications`→`#/login`; guest guard `#/notifications`→`#/login`; failed login → error notice, no session; invalid stored token on boot → cleared + restore notice. Screenshots reviewed (01-login … 05-session-restore-failure) |
| 4 | Static contract cross-check vs `docs/openapi.yaml` (temp script, js-yaml) | **PASS 45/45**: 19 frontend operations exist in the spec; all parsed response-envelope keys match the spec's required keys; all 7 DTO interfaces match spec properties |
| 5 | Placeholder/dead-code sweep (`"implemented in Phase"`, old `api.ts`) | **PASS** (none; placeholder file removed) |
| 6 | Auth-correction greps (`auth: false`, `scd.session.v1`, role guard, single 401 path) | **PASS** |
| 7 | Design critique from screenshots + WCAG contrast audit of the token palette | **PASS after fix**: unread badge was ink-on-brass ≈2.9:1 → changed to white-on-brass 4.67:1 (AA); all other pairs ≥4.5:1 |
| 8 | Headless-Edge mobile render at 390×844 (`scrollWidth > innerWidth` probe + screenshot `06-register-mobile-390`) | **PASS** — no horizontal overflow; layout reviewed |
| 9 | `npm test --prefix backend` (ordinary suite) + `npm run test:integration --prefix backend` (real-DB suites) | **PASS 523/523** (21 suites) and **PASS 31/31** (6 suites, incl. review/payment journeys A–D and crash-recovery) |
| 10 | Live API journey vs running backend + PostgreSQL (temp script `api-journey.mjs`) — every scenario previously blocked | **PASS 48/48**: register returns `{user}` with no token; duplicate → 409; wrong password → 401 "Invalid email or password"; empty states for a fresh student; draft create/edit; PNG upload → 201, byte-identical download with original filename; `.txt` → 400, 6 MB → 413; submit + double-submit/edit → 409; return → comment in history → resubmit; approve → initiate payment → mock failure returns application to approved → retry mock success → registered with txId; rejected is final (later ops 409, payment 409); real notifications + unread-count decrease on mark-read; no/garbage/**forged-expired** token → 401; registrar→403 on student routes, student→403 on review; foreign notification → 404 |
| 11 | Live UI end-to-end through headless Edge (Vite → proxy → Express → PostgreSQL; registrar steps via real API — registrar UI is Task 12; temp script `ui-journey.mjs`) | **PASS 19/19**: live 401 login message with no session; registrar login refused with token never stored; register → success + redirect, no session; student login → empty list → create draft → UI upload → submit with inline confirm → registrar return → UI shows the comment → resubmit → approve → Pay → simulate failure → retry → simulate success → **Registered** + receipt; badge 4 from real events → mark-read decreases it; garbage session on boot → real 401 → cleared + expiry notice. Screenshots `10-ui-login-live` … `27-ui-session-expired-live` reviewed |

**Environment note (final verification, 2026-12-21):** during final
verification Docker became available in this environment and the project's
`scd-db` container was running (`docker compose ps` → db healthy;
migrations `001`–`004` already applied; registrar seeded via
`npm run seed:registrar` with environment-provided synthetic credentials).
The backend dev server and Vite were started locally for rows 10–11 and
stopped afterwards; the container was left as found. The E2E set that was
earlier documented as blocked (full workflow, real notifications, invalid
credentials, expired token, document type/size rejections, registrar
blocking, empty states) is now executed and passing — rows 10 and 11 are
those results, produced by the scripts named above (kept outside the
repository in the session temp directory). Nothing was simulated or faked.


## 6. Files changed by this task

- `frontend/src/api.ts` — **deleted** (replaced by `frontend/src/api/`)
- `frontend/src/App.tsx`, `frontend/src/index.css` — rewritten
- **New (26):** `frontend/src/{types.ts,router.ts,format.ts}`,
  `frontend/src/api/{client,auth,applications,documents,payments,notifications}.ts`,
  `frontend/src/auth/AuthContext.tsx`,
  `frontend/src/hooks/{useResource.ts,unreadCount.ts}`,
  `frontend/src/components/{AppShell,Feedback,StatusBadge,StatusProgress,HistoryTimeline,DocumentPanel,PaymentPanel,ApplicationForm}.tsx`,
  `frontend/src/pages/{LoginPage,RegisterPage,ApplicationsPage,ApplicationDetailPage,NotificationsPage}.tsx`
- `README.md` — student-portal section, layout line, status updated
- `docs/reports/TASK-11-STUDENT-FRONTEND.md` — this file

No backend, migration, `package.json`, `docs/openapi.yaml` or Task 10 file
was modified. Nothing committed (awaiting approval).

## 7. Known limitations

- Live E2E was executed on 2026-12-21 (§5 rows 9–11) after the database
  became available; re-run rows 10–11 after any schema or workflow change.
  Their scripts live outside the repository (session temp directory).
- Notifications refresh by 30 s polling/focus — no push channel exists in
  the backend.
- Documents are append-only (no delete endpoint); uploads are offered only
  while `draft`/`needs_adjustment` as workflow guidance — the backend
  authorizes by ownership and remains authoritative.
- "Mark all as read" is not offered (no bulk endpoint; per-item only).
- No frontend unit-test framework was added (dependency floor); automated
  coverage is the existing backend suites (ordinary + integration, row 9),
  the API/UI journeys (rows 10–11) and the browser smoke + contract
  cross-check (rows 3–4), whose scripts live outside the repository in
  the session temp directory.
