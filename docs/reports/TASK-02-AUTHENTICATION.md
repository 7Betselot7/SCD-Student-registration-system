# Task 2 — Authentication Component: Final Report

- **Project:** P7 — Student Registration and Approval System (SWEG5107)
- **Branch:** `task/02-authentication` (based on `111f045` Task 1)
- **Status:** Complete, verified, **not committed** — awaiting project-manager review
- **Date:** 2026-12-16

---

## 1. What was implemented

### 1.1 Authentication component (original Task 2)

A logical component inside the modular-monolith backend (`backend/src/components/auth/`)
with a clean public API (`index.ts` = the component "ball"):

| Part | File | Responsibility |
|------|------|----------------|
| Types | `types.ts` | `Role` (`student` \| `registrar`), `AuthUser`, `SafeUser`, `UserRow` |
| Repository | `repository.ts` | `users` table access; maps UNIQUE violation (23505) → 409 |
| Service | `service.ts` | `register` / `login` / `getProfile`, `signToken`, `verifyToken`, validation |
| Middleware | `middleware.ts` | `authenticate` (attaches `req.user`), `requireRole(...roles)` |
| Routes | `routes.ts` | `POST /api/auth/register`, `POST /api/auth/login`, `GET /api/auth/me` |
| Public API | `index.ts` | Exports `authRouter`, `verifyToken`, `authenticate`, `requireRole` |

Key behaviors:

- **Registration always creates a student** — `role: 'student'` is hardcoded in the
  service; `req.body.role` is never read (role-escalation attempts proven inert).
- **Passwords** hashed with bcrypt (cost 10) before storage; plaintext never reaches
  the database, logs, or API responses.
- **JWTs** signed HS256 with `config.jwtSecret` (env `JWT_SECRET`, lazy getter that
  throws with instructions if unset → fail-fast at boot), 8-hour expiry, claims:
  `sub` (user id), `role`.
- **Registrar bootstrap:** `npm run seed:registrar` (`scripts/seed-registrar.ts`) —
  credentials come only from `SEED_REGISTRAR_EMAIL` / `SEED_REGISTRAR_PASSWORD`;
  refuses to run when either is missing (exit 1 before any DB access); never
  hardcodes a password.
- Mounted in `app.ts` behind the health router; async errors routed through
  `asyncHandler` + `errorHandler`.

### 1.2 Review corrections (this review cycle)

Five issues from the final review were fixed **without restructuring** working code:

1. **PostgreSQL BIGINT/INT8 precision** (`backend/src/core/db.ts`)
   The INT8 type parser now converts with `Number(value)` and only returns the
   value when `Number.isSafeInteger()` is true; otherwise it throws a descriptive
   error containing the raw value (`exceeds JavaScript's safe integer range …
   refusing to return a rounded value`). No silently rounded IDs.

2. **JWT subject validation** (`backend/src/components/auth/service.ts`)
   - `jwt.verify(..., { algorithms: ['HS256'] })` — verification explicitly
     restricted to HS256 (rejects `alg=none` and algorithm-confusion attacks).
   - Subject must be a string matching `/^\d+$/`.
   - `Number.isSafeInteger(userId)` **and** `userId > 0` required.
   - Role whitelist and token-expiry checks preserved unchanged.

3. **Login password validation** (`service.ts`)
   Shared helper `assertPasswordMaxBytes()` (72 UTF-8 bytes) is now called by
   **both** registration and login, before the credential lookup — bcrypt can
   never silently truncate. Generic `401 Invalid email or password` responses
   for unknown emails / wrong passwords are unchanged.

4. **Registrar seed collision handling** (`backend/scripts/seed-registrar.ts`)
   - No account → create registrar (`INSERT … ON CONFLICT DO NOTHING`).
   - Existing **registrar** → report `already exists (no change)`, exit 0,
     no write performed (verified: only the inspection `SELECT` runs).
   - Existing **student (any non-registrar role)** → refuse with a clear error,
     exit 1 — **never promotes or modifies** an existing account.
   - Lost insert race → re-inspects and applies the same policy.
   - Password policy added: at least 8 characters, at most 72 UTF-8 bytes,
     validated in `readSeedCredentials()` **before** any DB access.
   - Environment-only credentials and bcrypt hashing preserved.

5. **Bearer token parsing** (`backend/src/components/auth/middleware.ts`)
   Scheme matched with `/^Bearer\s+(\S+)$/i` on the trimmed header —
   `Bearer`, `bearer`, `BEARER` (any casing) accepted per RFC 7235.
   Missing headers, wrong schemes (e.g. `Basic`), and empty tokens still
   rejected with `401 Authentication required`.

---

## 2. Files created and modified

### Created (untracked — 12 files)

| File | Purpose |
|------|---------|
| `backend/src/components/auth/types.ts` | Auth types |
| `backend/src/components/auth/repository.ts` | users table access |
| `backend/src/components/auth/service.ts` | register/login/profile/JWT logic |
| `backend/src/components/auth/middleware.ts` | `authenticate`, `requireRole` |
| `backend/src/components/auth/routes.ts` | HTTP endpoints |
| `backend/src/components/auth/index.ts` | Component public API |
| `backend/scripts/seed-registrar.ts` | Registrar seed script |
| `backend/tests/setupEnv.ts` | Test env fixtures (JWT_SECRET) |
| `backend/tests/auth.unit.test.ts` | 41 unit tests |
| `backend/tests/auth.api.test.ts` | 16 Supertest API tests |
| `backend/tests/db.test.ts` | 3 INT8-parser tests |
| `backend/tests/seed-registrar.test.ts` | 6 seed policy tests |

### Modified (9 files)

| File | Change |
|------|--------|
| `backend/src/core/db.ts` | Generic `query<R>()`, safe INT8 parser (see correction 1) |
| `backend/src/core/config.ts` | Lazy `jwtSecret` getter (throws if env var missing) |
| `backend/src/core/errors.ts` | `asyncHandler` for Express 4 async routes |
| `backend/src/app.ts` | Mounts `authRouter` |
| `backend/package.json` (+lock) | `seed:registrar` script; bcrypt, jsonwebtoken, types |
| `backend/jest.config.js` | `setupFiles: tests/setupEnv.ts` |
| `.env.example` | `JWT_SECRET` placeholder + instructions |
| `README.md` | Auth endpoints + seed script documentation |

---

## 3. Tests and actual results

**Command:** `npm run typecheck && npm test && npm run build` (in `backend/`)

| Check | Result |
|-------|--------|
| Typecheck (`tsc --noEmit`) | ✅ clean, 0 errors |
| Jest | ✅ **6 suites, 76/76 tests passed** (9.6 s) |
| Build (`tsc -p tsconfig.build.json`) | ✅ clean |

**Test count unchanged at 76/76 as expected:** Task 2 originally delivered 55 tests
(8 eventBus + 3 health + 44 auth). The review added 21 tests (55 + 21 = 76):

| Correction | New tests |
|------------|-----------|
| INT8 parser (`db.test.ts`) | 3 — normal ids incl. `MAX_SAFE_INTEGER`; unsafe value throws descriptive error; never returns a rounded value |
| JWT subject (`auth.unit.test.ts`) | 3 — zero subject rejected; `2^53` subject rejected; `alg=none` unsigned token rejected |
| Login 72-byte | 3 — unit 73 ASCII bytes → 400; unit 74-byte multibyte (`é`×37) → 400; API 73 bytes → 400 |
| Seed policy (`seed-registrar.test.ts`) | 6 — create when absent; existing registrar → no write (SELECT only); existing student → refuses, no INSERT/UPDATE; lost-race re-check; password <8 chars refused; password >72 bytes (ASCII and multibyte) refused |
| Bearer casing (`auth.unit.test.ts`) | 6 — `test.each` accepts `Bearer`/`bearer`/`BEARER`/`BeArEr`; `Basic` → 401; empty token after `Bearer` → 401 |

Existing coverage preserved: bcrypt hash/verify, register role-hardcoding,
JWT roundtrip/expiry/forged-secret/malformed/non-numeric-subject, `requireRole`
401/403 matrix, generic 401 anti-enumeration, API register 201/409/400,
login 200/401/400, `/me` 200/401, registrar probe 200/403/401, seed env refusals.

---

## 4. Live verification results (real PostgreSQL)

Server: `node dist/index.js` (current build) against `scd-db` container; all
processes stopped afterwards — **port 4000 free**.

| # | Check | Actual result |
|---|-------|---------------|
| A1 | Login → user id type | `"id":1` — JSON **number** (INT8 parser OK) |
| A2 | `Authorization: bearer <token>` | **200** |
| A2 | `Authorization: BEARER <token>` | **200** |
| A2 | `Authorization: Basic …` | **401** (expected) |
| A3 | Login with 73-byte password | **400** `Password must be at most 72 bytes` (expected) |
| A4 | Seeded registrar login | **200**, `role:"registrar"` |
| B1 | Seed with existing registrar email | `Registrar already exists (no change)`, **exit 0** |
| B2 | Seed with existing **student** email | `Refusing to seed: … never promoted or modified automatically.`, **exit 1** |
| B3 | Seed with new email | `Registrar seeded: registrar.seedtest@example.edu`, **exit 0** |
| B4 | Re-run B3 (idempotency) | `Registrar already exists (no change)`, **exit 0** |
| B5 | Seed with 3-char password | `… must be at least 8 characters.`, **exit 1** (before DB) |
| B6 | Seed with 73-byte password | `… must be at most 72 UTF-8 bytes.`, **exit 1** (before DB) |
| DB | `SELECT id, email, role, hash` | 4 users; `live.smoke` still **student** (not promoted); `registrar` + `registrar.seedtest` = **registrar**; all hashes `$2b$10$` (bcrypt, never plaintext) |

---

## 5. Remaining limitations

- **Nothing committed or pushed** — the Task 2 changes, final report, and .gitattributes await
  review. Suggested commit message when approved:
  `feat: authentication component with review fixes - Task 2`
- **Synthetic live-DB data:** 4 users remain in `scd_db` from testing
  (`live.smoke`, `sneaky`, `registrar`, `registrar.seedtest`) — synthetic test
  data only; not deleted without permission.
- **`JWT_SECRET`:** local `.env` holds a random value (gitignored);
  `.env.example` ships a placeholder — real deployments must replace it.
- **Login timing side-channel:** unknown email skips `bcrypt.compare`, so
  response timing can differ slightly from a wrong password — accepted
  simplification for this scope.
- **Not part of this task (later tasks):** frontend auth screens (Task 4/11),
  OpenAPI entries for these endpoints (Task 4), GitHub Actions CI (Task 14),
  Application Management (Task 3 — not started).
