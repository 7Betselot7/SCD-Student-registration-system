# Implementation Plan — Deadline-Focused Sequence

**Deadline: December 18, 2026 (Friday, until lunchtime).**
Available time — exactly three slots, no other time is assumed:

| Slot | When | Budget |
|------|------|--------|
| **A** | Today, Dec 16 | ~3 hours |
| **B** | Thursday, Dec 17 — afternoon/evening after the exam | one working session |
| **C** | Friday, Dec 18 — morning until lunchtime | final window before deadline |

Priority order across all slots: **a complete end-to-end student application →
document upload → registrar decision → mock payment workflow first**, then the
mandatory deliverables (integration test, Docker packaging, UML, GitHub Actions,
documentation, presentation). One task per instruction from the project manager;
each task is tested before the next begins.

## Working agreement (GitHub + Trello)

- **GitHub:** feature branch per task (`task/N-short-name`), pull request opened
  for review before merge to `main`, meaningful commit messages. Root `README.md`
  and a GitHub Actions workflow (install → typecheck → `npm test`) land in Task 14.
- **GitHub Actions:** the workflow runs **on every push and on pull requests**.
- **Trello:** board columns **To Do → Doing → Review → Done**. Every task below is a
  card with a real assignee (owner column). Cards move only with real state:
  Doing = work started, Review = PR open, Done = PR merged.
- **Honesty:** commits, PRs, Trello assignments and contribution graphs must reflect
  work actually performed. Never fabricate commits, contributions or tool outputs.

## Component ownership (five members)

`M1`–`M5` are **placeholders** until actual member identities are supplied.
Frontend, Docker and documentation are shared so every member has genuine code
ownership in both an owned component and shared areas.

| Member | Component ownership (primary) | Shared responsibilities |
|--------|-------------------------------|-------------------------|
| M1 | Authentication Component | Core scaffold, GitHub Actions CI, frontend (auth screens) |
| M2 | Application Management, Review Workflow | frontend (application + review screens) |
| M3 | Document Management, Payment Adapter | Docker images (backend, frontend) |
| M4 | Notification Component | Docker Compose, frontend (notification list) |
| M5 | Report Management Component | README, UML diagram, documentation |

---

## Slot A — Today, Dec 16 (~3 hours): foundation + the two anchor components

### Task 1: Repo, Trello board, scaffold, schema — Owner: M1
- GitHub repository; monorepo layout: `backend/` (Express + TS + Jest),
  `frontend/` (Vite + React + TS), `docs/`, `.gitignore`, `.env.example`.
- Trello board with **To Do / Doing / Review / Done**; cards for all tasks below
  with the owners listed above.
- PostgreSQL schema SQL for all component tables (`users`, `applications`,
  `application_status_history`, `documents`, `notifications`, `payments`) with the
  status enum **without `resubmitted`**: `draft, submitted, needs_adjustment,
  approved, rejected, payment_pending, registered`.
- Shared core: `backend/src/core/` — `eventBus.ts` (`publish`/`subscribe`),
  `config.ts`, `db.ts`, `errors.ts`.
- **Exit:** `npm test` runs (empty suite OK), `tsc` compiles; Trello board exists.

### Task 2: Authentication Component + registrar seed — Owner: M1
- Register (students only) / login / me, bcrypt, JWT, `verifyToken`/`requireRole`
  ports, `users` repository.
- `backend/scripts/seed-registrar.ts` (`npm run seed:registrar`): reads
  `SEED_REGISTRAR_EMAIL` / `SEED_REGISTRAR_PASSWORD` from env, refuses to run if
  missing, bcrypt-hashes, idempotent upsert. No hardcoded passwords.
- **Exit:** unit tests (hashing, token, roles, seed refuses without env) +
  Supertest auth tests green; PR open.

### Task 3: Application Management Component — Owner: M2
- CRUD drafts, submit, **resubmit action** (from `needs_adjustment`: history row
  `resubmit`, status → `submitted`, publish `application.resubmitted`),
  full state machine incl. `payment_pending`/`registered`, ownership checks,
  `changeStatus` port, `getReportRows(filters)` read port, list/get for both roles;
  publish `application.submitted`.
- **No dependency on Document Management** (no submit-time completeness check).
- **Exit:** unit tests (complete transition table; `resubmitted` never a current
  status; `getReportRows` status/date filters) + route tests green; PR open.

### Task 4: OpenAPI skeleton — Owner: M4
- `docs/openapi.yaml` covering the endpoints built so far (auth, applications) and
  the status enum; contract-test harness (Supertest + schema checks).
- **Exit:** contract test passes against Task 2/3 routes.
- **Status (closed during Task 10): DONE — `docs/openapi.yaml` exists as an
  OpenAPI 3.1.0 contract covering all 23 implemented HTTP operations**
  (health, auth ×3, applications ×7, documents ×3, review, payments ×3,
  notifications ×3, reports ×2) with shallow schemas — 33 component schemas
  including the seven-status `ApplicationStatus` enum and the four-value
  `PaymentStatus` enum. Validation: Ajv 8 (`Ajv2020` + `ajv-formats`, js-yaml
  for parsing) through `backend/integration/openapi-contract.ts`, using Ajv's
  native `$ref` resolution. Spec integrity is enforced by
  `backend/tests/openapi.contract.test.ts` (ordinary suite); the Task 10
  integration journeys validate key live responses against the same spec.

---

## Slot B — Thursday, Dec 17 (after exam): remaining backend + integration test

Order is dependency-driven; owners pair up where noted.

### Task 5: Document Management Component — Owner: M3
- Multer upload, PDF/JPG/PNG + 5 MB validation, storage dir, list/download with
  access control; `listByApplication` port; depends on Applications
  `assertOwnership` (one-way, no cycle).
- **Exit:** unit tests (file filter rejects bad type/size) + upload/download route tests green.

### Task 6: Review Workflow Component — Owner: M2
- `POST /:id/review` (approve/reject/return + comment), registrar-only, status must
  be `submitted`, `changeStatus` calls, `EventBus.publish("review.decided")`.
- **Exit:** unit tests (decision → status, invalid transitions blocked) + route
  tests for all three decisions and both roles green.

### Task 7: Payment Adapter Component (mock only) — Owner: M3
- Intent **only from `approved`** → `payment_pending` (409 otherwise); sandbox
  confirm → `registered`; failure/cancel → back to `approved`; publish
  `payment.confirmed`; fake tx ids, no external calls.
- **Exit:** unit tests (approved gate, success + failure) + route tests green.

### Task 8: Notification Component + event contracts — Owner: M4
- `notify()` port, notification records, list/unread-count endpoints; complete
  `EventMap` in `core/eventBus.ts`; subscribe Notification to all four events
  (`application.submitted`, `application.resubmitted`, `review.decided`,
  `payment.confirmed`).
- **Exit:** unit tests (event payload → notification mapping) green.

### Task 9: Report Management Component — Owner: M5
- ExcelJS `.xlsx` export + summary counts; query params `status`, `fromDate`,
  `toDate` passed to `Applications.getReportRows(filters)` (no direct SQL on
  `applications`); registrar-only.
- **Exit:** unit tests (filters forwarded, row counts, role gate) + download route test green.

### Task 10: Integration / contract test — Owner: M2 (with M3)
- One Supertest suite covering **review + payment end-to-end** (ARCHITECTURE §10):
  submit → approve → payment intent → mock confirm → `registered`; reject (final);
  return → resubmit → status `submitted` with `resubmit` history row; negative
  payment on non-approved → 409; key responses validated against `docs/openapi.yaml`.
- **Exit:** full backend suite green; PRs merged; component cards in Review/Done.
- **Status (completed 2026-12-20): implementation + tests COMPLETE** —
  `backend/integration/review-payment-flow.test.ts` (journeys A–D) passes
  against real PostgreSQL. Actual results: independent run **1 suite / 4
  tests green**; full integration suite **6 suites / 31 tests green**;
  ordinary suite (incl. `backend/tests/openapi.contract.test.ts`)
  **21 suites / 523 tests green**; typecheck and production build clean;
  migrations unchanged (001–004). Report:
  `docs/reports/TASK-10-INTEGRATION-CONTRACT.md`. (PR/Trello steps still
  pending — no commit made in this session.)

**Slot B gate:** if time runs short, frontend polish is cut — never this task.

---

## Slot C — Friday, Dec 18 morning until lunchtime: packaging + deliverables

### Task 11: Minimal frontend, end-to-end — Owners: M1 (auth screens), M2 (application
+ review screens), M3 (upload + payment), M4 (notifications), M5 (report page)
- Just enough React to demo the complete E2E path: register/login → create draft →
  upload document → submit → registrar decision → mock payment → registered;
  notification list; report download with status/date filters.
- Plain CSS, React state only (no state library, no design system).
- **Exit:** `npm run build` succeeds; manual smoke of student + registrar paths.

### Task 12: Docker images + Compose — Owners: M3 (Dockerfiles), M4 (compose)
- `frontend/Dockerfile`, `backend/Dockerfile`, compose with env vars (incl.
  `SEED_REGISTRAR_*`), healthchecks, DB volume; nginx proxies `/api` to backend;
  registrar seed run documented in README.
- **Exit:** `docker compose up --build` serves the complete system; smoke test passes.

### Task 13: UML component diagram (actual file) — Owner: M5
- Ball-and-socket component diagram drawn with a UML tool (draw.io/diagrams.net or
  PlantUML) → `docs/uml-component-diagram.png` + editable source; seven components +
  EventBus as infrastructure; sockets/balls match ARCHITECTURE §2.
  The ASCII sketch is **not** the deliverable.
- **Exit:** diagram file committed and rendered correctly.

### Task 14: README + GitHub Actions — Owners: M1 (CI), M5 (README)
- GitHub Actions workflow: install → typecheck → `npm test`, triggered **on every
  push and on pull requests**.
- Root `README.md`: setup, run, test, docker, seed-registrar instructions.
- **Exit:** CI green on a push and on a PR; README verified from a clean clone.

### Task 15: Final verification + documentation + presentation — Owner: all members
- Re-run the full test suite; record results honestly.
- Reconcile `docs/ARCHITECTURE.md` with as-built code; update the compliance matrix
  marking each requirement **implemented + verified** only where true.
- Presentation slides (group): components/interfaces, ball-and-socket diagram,
  composition style, integration pattern, event contracts, reuse (ExcelJS, Multer),
  test results, packaging decision + its risk.
- Trello: cards moved to Done only when their PR is merged.
- **Exit:** every mandatory deliverable present or explicitly reported as missing;
  nothing claimed complete without evidence.

---

## Essential vs simplifiable

**Essential — cut anything else first, never these:**
1. E2E core workflow: application → upload → registrar decision → mock payment →
   registered, with notifications recorded.
2. Auth with two roles + seeded registrar (env credentials).
3. Unit tests for the seven components; integration/contract test for review +
   payment (Task 10).
4. Three Docker images + Compose running the system.
5. OpenAPI contract for implemented endpoints.
6. UML ball-and-socket diagram as an actual file (Task 13).
7. GitHub Actions on push + PR (Task 14).
8. README + ARCHITECTURE/PLAN + updated compliance matrix.
9. Presentation slides.

**Simplifiable — cut in this order under time pressure:**
- Frontend styling and layout (plain forms are enough; no responsive polish).
- Report surface: only the two filter params (`status`, `fromDate`/`toDate`); no
  charts, no pagination.
- Notification UI: plain list + unread count; no bulk actions.
- OpenAPI depth: cover implemented endpoints with shallow schemas.
- Contract-test depth: validate the Task 10 journey's key responses, not every endpoint.
- Status history: stored in DB and asserted in tests; simple log display or none in the UI.
- Trello upkeep: minimum honest card moves.
- No password reset, no refresh tokens, no email/SMS channels.

## Risks

1. **Packaging interpretation (known):** the lecturer may read "separate Docker
   image for each deployable component" more strictly (e.g., one image per logical
   component). We keep the modular monolith, never claim the seven modules are
   independently deployable, and document the interpretation (ARCHITECTURE §8);
   presentation should state it explicitly.
2. **Time:** three slots only; Friday ends at lunchtime. Frontend polish and
   OpenAPI depth are the designated sacrifice areas; Tasks 10 and 13 are
   non-negotiable.
3. **Member identities unknown:** M1–M5 are placeholders; ownership must be
   remapped on real identities — do not attribute commits to people who did not
   make them.
4. **Docker availability:** confirm Docker Desktop works on the dev machine in
   Slot A; a failure discovered Friday morning would jeopardize Task 12.
5. **No document-completeness check at submit** (removed to eliminate the
   Applications ↔ Documents cycle): a deliberate simplification to disclose in the
   presentation if asked.
6. **Presentation competes with Friday coding:** draft slides during Slot B evening
   if possible; Task 15 includes them as a hard deliverable.
