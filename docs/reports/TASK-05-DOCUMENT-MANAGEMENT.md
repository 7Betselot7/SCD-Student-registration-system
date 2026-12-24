# Task 5 — Document Management Component

**Branch:** `task/05-document-management` · **Base:** `2a611aa` (Task 3) ·
**Status:** implemented and verified — **not committed** (per instructions)

## 1. Component responsibilities

The Document Management component is a code module inside the backend
process (one of the seven logical components — not a separate deployable).
It is the **sole owner** of the `documents` table.

Responsibilities:

1. Accept authenticated document uploads for an application (Multer, one
   file per request, multipart field `file`).
2. Validate uploads: allow-listed type/extension, claimed MIME consistency,
   **magic-byte content check**, 5 MB size cap, non-empty, filename ≤ 255.
3. Store files on local disk under safe, unique names (UUID + allow-listed
   extension); keep the client filename only as metadata.
4. List an application's documents (students: own only; registrars: any).
5. Download a document as an authenticated, authorization-checked stream
   with attachment headers — the storage directory is never exposed as a
   public static path.
6. Clean up the stored file whenever anything fails after the file was
   written (ownership, validation, database insert).
7. Provide the programmatic port `listByApplication(applicationId)` for
   later components.

### Interfaces

**Provided (HTTP):** the three endpoints in §3.

**Provided (programmatic):**

```ts
// backend/src/components/documents/index.ts
listByApplication(applicationId: number): Promise<SafeDocument[]>
// No authorization inside — the CALLER must enforce its own access rules.
// HTTP routes deliberately use service.list() instead.
```

**Required:**

| From | Symbols | Used for |
|------|---------|----------|
| Authentication | `authenticate`, `requireRole` (middleware), `Role` (type) | 401/403 gates on every endpoint |
| Application Management | `assertOwnership`, `getById` | student ownership check; registrar existence check |

Dependency direction is **one-way: Documents → Applications** (no cycle).
The component never queries the `applications` table directly.

**Public response type** (`toSafeDocument`): `id, application_id,
original_name, mime_type, size_bytes, uploaded_by, created_at` — the
internal `stored_name` (on-disk filename) is never serialized.

## 2. Authorization rules

| Actor | Upload | List | Download |
|-------|--------|------|----------|
| Unauthenticated | 401 | 401 | 401 |
| Student, own application | 201 | 200 | 200 (own docs) |
| Student, someone else's application | **404** (existence not leaked) | **404** | **404** |
| Student, nonexistent application | 404 | 404 | — |
| Registrar | **403** (never uploads) | 200 (any existing app; 404 if app missing) | 200 (any doc, for review) |
| Invalid path id (`abc`, `..`, `%2e%2e`, encoded slash) | 400 | 400 | 400 |

Ownership is enforced exclusively through `Applications.assertOwnership`
(the registrar path uses `Applications.getById` only to distinguish
"missing application" from "empty list"). No direct `applications` reads.

## 3. API endpoints (actual behavior)

### `POST /api/applications/:applicationId/documents`
- **Auth:** Bearer token, role `student` (registrar → 403).
- **Body:** `multipart/form-data` with a single file field **`file`**.
- **201:** `{ "document": { id, application_id, original_name, mime_type,
  size_bytes, uploaded_by, created_at } }` — no storage details.
- **Errors:** 400 (invalid id / missing file / empty file / unsupported or
  mismatched type / content not matching declared type / filename > 255),
  401, 403, 404 (not owner or missing application), **413** (file > 5 MB),
  500 on database failure (stored file removed first).
- Extra multipart fields are ignored — `uploaded_by` always comes from the
  JWT.

### `GET /api/applications/:applicationId/documents`
- **Auth:** Bearer token.
- **200:** `{ "documents": [ SafeDocument, ... ] }` (newest first).
- **Errors:** 400 (invalid id), 401, 404 (student not owner / registrar +
  application missing).

### `GET /api/documents/:documentId/download`
- **Auth:** Bearer token; student must own the document's application.
- **200:** raw file bytes with `Content-Type` (stored MIME),
  `Content-Length`, and
  `Content-Disposition: attachment; filename="<ascii-sanitized>";
  filename*=UTF-8''<percent-encoded original name>` (RFC 5987).
- **Errors:** 400 (invalid id), 401, 404 (no document / not owner / row
  exists but file missing on disk).

## 4. File validation and storage behavior

**Multer** (v2.5.0, the only new package; `@types/multer` added):

- `limits: { fileSize: 5 × 1024 × 1024, files: 1 }` → oversize raises
  `LIMIT_FILE_SIZE`, translated to **413**; Multer removes the partial file
  itself.
- `fileFilter` (`documentFileFilter`, exported for unit tests): extension
  must be `.pdf/.jpg/.jpeg/.png` **and** the claimed MIME must equal the
  extension's mapped type (`application/pdf` / `image/jpeg` /
  `image/png`) → otherwise 400 before any bytes are written.
- Storage: `multer.diskStorage` in `config.uploadDir`
  (`UPLOAD_DIR` env override, default `<cwd>/uploads`; created at startup;
  **git-ignored** at `.gitignore` line 26; never mounted statically).
- **Storage filename = `randomUUID() + allow-listed extension`.** The raw
  client filename is never used as a filesystem name; it is stored only as
  the `original_name` metadata column and in download headers.

**Service-level checks** (every failure after the file exists unlinks it):

1. `assertOwnership` (404) — orphan removed.
2. `size === 0` → 400; `size > 5 MB` → 413 (defense in depth; matches the
   `size_bytes` schema CHECK); filename > 255 chars → 400.
3. **Magic bytes**: first bytes of the stored file must equal the signature
   of the extension's type — `%PDF-`, `FF D8 FF` (JPEG), `89 50 4E 47 …`
   (PNG). A `.pdf` containing PNG bytes → 400 *"File contents do not match
   the declared file type"* and the file is deleted.
4. `documentsRepository.create` failure → stored file deleted, error
   rethrown (no orphan on DB failure).

**Path safety:**

- Request parameters only ever carry numeric ids, validated by `parseId`
  (positive safe integer) — **before** Multer runs, so an invalid id can
  never create a file. Encoded traversal (`%2e%2e`, `..%2F…`) never reaches
  the filesystem (400).
- Download paths are built exclusively from the `stored_name` column via
  `buildStoragePath`, which rejects empty names, any `..`, and any value
  where `path.basename(name) !== name` (404) — a tampered row still cannot
  escape the upload directory. The file must exist and be readable (404
  otherwise) before streaming starts.

## 5. Files created and modified

**Created (component, 5 files):**

- `backend/src/components/documents/types.ts` — `DocumentRow`,
  `SafeDocument`, `toSafeDocument`
- `backend/src/components/documents/repository.ts` — `create`, `findById`,
  `listByApplication` (sole owner of the `documents` table)
- `backend/src/components/documents/service.ts` — `upload`, `list`,
  `resolveDownload`, `listByApplication` (port), `buildStoragePath`,
  `MAX_FILE_SIZE`, `ALLOWED_TYPES`, magic-byte sniffing, orphan cleanup
- `backend/src/components/documents/routes.ts` — Multer config,
  `documentFileFilter`, `handleUpload` error translation, 3 endpoints
- `backend/src/components/documents/index.ts` — public interface

**Created (tests, 2 files):**

- `backend/tests/documents.unit.test.ts` — 35 tests
- `backend/tests/documents.api.test.ts` — 32 tests

**Modified:**

- `backend/src/app.ts` — mount `documentsRouter`
- `backend/src/core/config.ts` — add `uploadDir` (env-overridable)
- `backend/tests/setupEnv.ts` — set `UPLOAD_DIR` to a temp dir for tests
- `backend/package.json`, `backend/package-lock.json` — `multer` (runtime),
  `@types/multer` (dev)

**Report:** `docs/reports/TASK-05-DOCUMENT-MANAGEMENT.md` (this file).

No Task 1–3 code was rewritten; the initial migration was not modified
(the existing `documents` table already enforced the 5 MB CHECK).

## 6. Tests and actual results

### Test suite (Jest, `npm test` in `backend/`)

| Check | Result |
|-------|--------|
| TypeScript typecheck | ✅ clean, 0 errors |
| New document tests | ✅ **67/67** (35 unit + 32 API) |
| **Full backend suite** | ✅ **11 suites, 297/297 passed** (230 pre-existing + 67 new — all earlier tests untouched and green) |
| Build (`tsc -p tsconfig.build.json`) | ✅ clean |

Unit tests (`documents.unit.test.ts`): upload success (safe metadata, UUID
stored name, file kept); content-mismatch / empty / >5 MB / long-filename /
ownership-failure / DB-failure all rejected **with the file removed**;
missing file 400; list ownership (student `assertOwnership`, registrar
`getById`, non-owner 404 with no rows read); download (404 missing doc,
owner path verified, registrar skips ownership, traversal `stored_name`
rejected, row-without-file 404); `buildStoragePath` (5 traversal cases →
404); `listByApplication` port (no authz inside); `documentFileFilter` (4
accepted + 6 rejected combinations); `MAX_FILE_SIZE === 5×1024×1024`.

API tests (`documents.api.test.ts`, real Express app + real Multer + real
files in the temp `UPLOAD_DIR`): 401 on all endpoints without token; 403
registrar upload; PDF/JPEG/PNG uploads → 201 with random stored name and no
`stored_name` leak; client `uploaded_by` field ignored; rejections: `.txt`,
MIME/extension mismatch, PNG-bytes-as-`.pdf` (400, insert never reached),
5 MB + 1 (413), empty (400), missing field (400), other student's app
(404), nonexistent app (404), invalid id before storage (400); DB failure →
500 **and the stored file removed** (checked on disk); list isolation (own
200 / other's 404 / registrar 200 / missing app 404 / empty 200 / bad id
400); download byte-identical with correct `Content-Type` and
`Content-Disposition` (owner + registrar), other student 404, missing 404,
bad id 400, `%2e%2e` and `..%2F…` traversal → 400, deleted-file row → 404.

### Live verification (real server + PostgreSQL container `scd-db`)

Server: `node dist/index.js` on `:4000`, health `{"status":"ok",
"database":"up"}`. Synthetic fixtures: students `t5.student1/2@test.local`,
registrar `registrar.task5@test.local` (password via seed env vars only),
applications 2 and 3.

| Check | Result |
|-------|--------|
| Upload PDF / JPEG / PNG (student, own app) | **201** each |
| Upload `.txt`, spoofed `.pdf` (PNG bytes), missing file | **400** each |
| Upload 5 MB + 1 file | **413** |
| Upload to another student's app / nonexistent app | **404** |
| Registrar upload | **403** · no token **401** · `abc` id **400** |
| List own (3 docs) / other's / registrar / registrar missing app / no token / bad id | **200×2 / 404 / 404 / 401 / 400** |
| Download (owner, registrar) | **200**, bytes **identical** to fixture (`cmp`), headers `Content-Type: application/pdf` + `filename="transcript.pdf"` |
| Download (other student / no token / missing doc) | **404 / 401 / 404** |
| Download `abc` / `%2e%2e` / `..%2F..%2Fetc%2Fpasswd` | **400** each |
| `backend/uploads/` contents | exactly 3 files, all UUID-named — rejected uploads left **no orphans** |
| Git hygiene | `git check-ignore` → `.gitignore:26:backend/uploads/`; 0 upload paths in `git status` |

Server stopped afterwards (`taskkill` on the listening PID); **port 4000
free**, no test servers left running. Temporary tokens/fixture files removed
outside the repo; synthetic rows (users 10–11, applications 2–3, documents
1–3, registrar task5) remain in the local dev database as allowed test data.

## 7. Remaining limitations

- The task message was truncated ("At minimum 2…"); the full explicit
  checklist that followed was implemented — flagged in case more items were
  intended.
- Local-disk storage only (as scoped: no cloud storage, no extra packages).
- Content validation is signature-based (magic bytes) — no virus scanning
  or deep format parsing (out of scope).
- One file per request (field `file`); no batch upload, no document
  delete/update endpoints (not required).
- `listByApplication` performs no authorization **by design** — documented
  as the caller's responsibility.
- Filename length is capped at 255 chars to match the schema column; longer
  names are rejected rather than truncated.
- Docker images/Compose for the deployables belong to a later task; live
  verification here used the local Node server against the existing
  PostgreSQL container.
- **Nothing committed or pushed**; no other task started.
