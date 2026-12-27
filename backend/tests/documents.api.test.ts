/**
 * Document Management Component — API/integration tests (Supertest).
 *
 * Runs the real Express app (routes + Multer + service + error handling)
 * with in-memory repositories and REAL files on disk in the temp upload
 * directory (UPLOAD_DIR set by tests/setupEnv.ts) — no PostgreSQL required.
 *
 * Covered: auth/role gates, upload validation (type, MIME, magic bytes,
 * 5 MB, empty, missing), ownership isolation, registrar review access,
 * download correctness (bytes, headers), path-parameter safety and orphan
 * cleanup when the database insert fails.
 */
import fs from 'fs';
import path from 'path';
import request from 'supertest';
import jwt from 'jsonwebtoken';

// In-memory applications store (only findById is needed by the ports used
// here; applications are seeded directly instead of created over HTTP).
jest.mock('../src/components/applications/repository', () => {
  type AnyRow = Record<string, any>;
  const apps: AnyRow[] = [];
  return {
    __apps: apps,
    __reset(): void {
      apps.length = 0;
    },
    create: async () => {
      throw new Error('not used in this test file');
    },
    findById: async (id: number) => apps.find((a) => a.id === id) ?? null,
    listByStudent: async (studentId: number) =>
      apps.filter((a) => a.student_id === studentId),
    listAll: async () => [...apps],
    updateProgramName: async () => null,
    applyTransition: async () => null,
    listHistory: async () => [],
    getReportRows: async () => [...apps],
  };
});

// In-memory documents store standing in for PostgreSQL. Multer writes the
// real file; create() records the metadata (including stored_name) so the
// download route can stream the actual bytes back. Category / soft-replace
// semantics mirror the real repository (Stage 1).
jest.mock('../src/components/documents/repository', () => {
  type AnyRow = Record<string, any>;
  const docs: AnyRow[] = [];
  let nextId = 1;
  let failNextCreate = false;
  let lastCreateInput: AnyRow | null = null;

  return {
    // The real module exports the repository under this name — keep the
    // shape identical so the service sees the same interface.
    documentsRepository: {
      create: async (input: AnyRow) => {
        lastCreateInput = input;
        if (failNextCreate) {
          failNextCreate = false;
          throw new Error('simulated database failure');
        }
        const row = {
          id: nextId++,
          application_id: input.applicationId,
          original_name: input.originalName,
          stored_name: input.storedName,
          mime_type: input.mimeType,
          size_bytes: input.sizeBytes,
          uploaded_by: input.uploadedBy,
          category: input.category ?? null,
          is_active: input.isActive ?? true,
          replaced_at: null as Date | null,
          created_at: new Date(),
        };
        docs.push(row);
        return { ...row };
      },
      promoteAsOnlyNationalId: async (applicationId: number, documentId: number) => {
        const target = docs.find(
          (d) => d.id === documentId && d.application_id === applicationId,
        );
        if (!target) return null;
        for (const d of docs) {
          if (
            d.application_id === applicationId &&
            d.category === 'national_id' &&
            d.id !== documentId
          ) {
            d.is_active = false;
            d.replaced_at = new Date();
          }
        }
        target.is_active = true;
        return { ...target };
      },
      findById: async (id: number) => {
        const found = docs.find((d) => d.id === id);
        return found ? { ...found } : null;
      },
      listByApplication: async (applicationId: number) =>
        docs
          .filter((d) => d.application_id === applicationId)
          .map((d) => ({ ...d }))
          .sort((a, b) => b.id - a.id),
      listActiveCategories: async (applicationId: number) => [
        ...new Set(
          docs
            .filter(
              (d) => d.application_id === applicationId && d.is_active && d.category !== null,
            )
            .map((d) => d.category as string),
        ),
      ],
    },
    __docs: docs,
    __lastCreateInput: () => lastCreateInput,
    __failNextCreate(): void {
      failNextCreate = true;
    },
    __reset(): void {
      docs.length = 0;
      nextId = 1;
      failNextCreate = false;
      lastCreateInput = null;
    },
  };
});

import { createApp } from '../src/app';
import { config } from '../src/core/config';

const app = createApp();
const appsRepo = jest.requireMock('../src/components/applications/repository');
const docsRepo = jest.requireMock('../src/components/documents/repository');

/** Tokens are crafted directly — authenticate() only verifies the JWT. */
function tokenFor(userId: number, role: 'student' | 'registrar'): string {
  return jwt.sign({ role }, process.env.JWT_SECRET!, {
    subject: String(userId),
    expiresIn: 3600,
  });
}

const student1 = tokenFor(1, 'student'); // owner of application 1
const student2 = tokenFor(2, 'student'); // owner of application 2
const registrar = tokenFor(9, 'registrar');

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

// --- file fixtures with real magic bytes -----------------------------------
const PDF_BYTES = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n');
const JPEG_BYTES = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
]);
const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
  0x49, 0x48, 0x44, 0x52,
]);

interface UploadFile {
  name: string;
  content: Buffer;
  type: string;
}

function uploadTo(
  token: string,
  applicationId: number | string,
  file?: UploadFile | null,
  fields: Record<string, string> = {},
) {
  const req = request(app)
    .post(`/api/applications/${applicationId}/documents`)
    .set(bearer(token));
  for (const [key, value] of Object.entries(fields)) {
    req.field(key, value);
  }
  if (file) {
    req.attach('file', file.content, {
      filename: file.name,
      contentType: file.type,
    });
  }
  return req;
}

function seedApplication(studentId: number): { id: number } {
  const id = appsRepo.__apps.length + 1;
  appsRepo.__apps.push({
    id,
    student_id: studentId,
    status: 'draft',
    program_name: 'BSc Computer Science',
    submitted_at: null,
    created_at: new Date(),
    updated_at: new Date(),
  });
  return { id };
}

beforeEach(() => {
  appsRepo.__reset();
  docsRepo.__reset();
  seedApplication(1); // application 1 → student 1
  seedApplication(2); // application 2 → student 2
});

// ---------------------------------------------------------------------------
// Authentication and role gates
// ---------------------------------------------------------------------------
describe('authentication and roles', () => {
  test('upload without a token → 401', async () => {
    const res = await request(app)
      .post('/api/applications/1/documents')
      .attach('file', PDF_BYTES, { filename: 'a.pdf', contentType: 'application/pdf' });
    expect(res.status).toBe(401);
  });

  test('list without a token → 401', async () => {
    const res = await request(app).get('/api/applications/1/documents');
    expect(res.status).toBe(401);
  });

  test('download without a token → 401', async () => {
    const res = await request(app).get('/api/documents/1/download');
    expect(res.status).toBe(401);
  });

  test('registrar upload → 403 (registrars never upload as students)', async () => {
    const res = await uploadTo(registrar, 1, {
      name: 'note.pdf',
      content: PDF_BYTES,
      type: 'application/pdf',
    });
    expect(res.status).toBe(403);
    expect(docsRepo.__docs).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Upload — accepted types
// ---------------------------------------------------------------------------
describe('upload (accepted)', () => {
  test('successful PDF upload returns 201 with safe metadata and a random stored name', async () => {
    const res = await uploadTo(student1, 1, {
      name: 'transcript.pdf',
      content: PDF_BYTES,
      type: 'application/pdf',
    });

    expect(res.status).toBe(201);
    expect(res.body.document).toMatchObject({
      application_id: 1,
      original_name: 'transcript.pdf',
      mime_type: 'application/pdf',
      size_bytes: PDF_BYTES.length,
      uploaded_by: 1,
    });
    // No storage details ever leave the API.
    expect(res.body.document).not.toHaveProperty('stored_name');

    const stored = docsRepo.__lastCreateInput();
    expect(stored.storedName).not.toBe('transcript.pdf'); // never the raw name
    expect(stored.storedName).toMatch(/^[0-9a-f-]{36}\.pdf$/); // uuid + ext
    expect(fs.existsSync(path.join(config.uploadDir, stored.storedName))).toBe(true);
  });

  test('successful JPEG upload → image/jpeg', async () => {
    const res = await uploadTo(student1, 1, {
      name: 'photo.jpg',
      content: JPEG_BYTES,
      type: 'image/jpeg',
    });
    expect(res.status).toBe(201);
    expect(res.body.document.mime_type).toBe('image/jpeg');
  });

  test('successful PNG upload → image/png', async () => {
    const res = await uploadTo(student1, 1, {
      name: 'scan.png',
      content: PNG_BYTES,
      type: 'image/png',
    });
    expect(res.status).toBe(201);
    expect(res.body.document.mime_type).toBe('image/png');
  });

  test('client-supplied uploaded_by field is ignored (token identity wins)', async () => {
    const res = await uploadTo(student1, 1,
      { name: 'x.pdf', content: PDF_BYTES, type: 'application/pdf' },
      { uploaded_by: '999' },
    );
    expect(res.status).toBe(201);
    expect(res.body.document.uploaded_by).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Upload — categories and National ID soft-replace (Stage 1)
// ---------------------------------------------------------------------------
describe('upload (categories)', () => {
  test('upload without a category → category null, active', async () => {
    const res = await uploadTo(student1, 1, {
      name: 'uncategorized.pdf',
      content: PDF_BYTES,
      type: 'application/pdf',
    });
    expect(res.status).toBe(201);
    expect(res.body.document.category).toBeNull();
    expect(res.body.document.is_active).toBe(true);
  });

  test('national_id upload is stored active with its category', async () => {
    const res = await uploadTo(
      student1,
      1,
      { name: 'id.jpg', content: JPEG_BYTES, type: 'image/jpeg' },
      { category: 'national_id' },
    );
    expect(res.status).toBe(201);
    expect(res.body.document).toMatchObject({
      category: 'national_id',
      is_active: true,
    });
    expect(res.body.document).not.toHaveProperty('stored_name');
  });

  test('a second national_id upload REPLACES the first (old row kept, deactivated)', async () => {
    const first = await uploadTo(
      student1,
      1,
      { name: 'old-id.jpg', content: JPEG_BYTES, type: 'image/jpeg' },
      { category: 'national_id' },
    );
    expect(first.status).toBe(201);

    const second = await uploadTo(
      student1,
      1,
      { name: 'new-id.png', content: PNG_BYTES, type: 'image/png' },
      { category: 'national_id' },
    );
    expect(second.status).toBe(201);
    expect(second.body.document.id).not.toBe(first.body.document.id);
    expect(second.body.document.is_active).toBe(true);

    const oldRow = docsRepo.__docs.find((d: any) => d.id === first.body.document.id);
    expect(oldRow.is_active).toBe(false); // replaced, not deleted
    expect(oldRow.replaced_at).not.toBeNull();

    // The list still shows both rows so history stays visible.
    const list = await request(app)
      .get('/api/applications/1/documents')
      .set(bearer(student1));
    expect(list.body.documents).toHaveLength(2);
    const activeIds = list.body.documents
      .filter((d: any) => d.category === 'national_id' && d.is_active)
      .map((d: any) => d.id);
    expect(activeIds).toEqual([second.body.document.id]);
  });

  test('multiple education_certificate uploads stay active together', async () => {
    await uploadTo(
      student1,
      1,
      { name: 'grade12.pdf', content: PDF_BYTES, type: 'application/pdf' },
      { category: 'education_certificate' },
    );
    const res = await uploadTo(
      student1,
      1,
      { name: 'diploma.pdf', content: PDF_BYTES, type: 'application/pdf' },
      { category: 'education_certificate' },
    );
    expect(res.status).toBe(201);
    expect(res.body.document.is_active).toBe(true);

    const active = docsRepo.__docs.filter(
      (d: any) => d.category === 'education_certificate' && d.is_active,
    );
    expect(active).toHaveLength(2);
  });

  test('unknown category → 400 and no row stored', async () => {
    const res = await uploadTo(
      student1,
      1,
      { name: 'transcript.pdf', content: PDF_BYTES, type: 'application/pdf' },
      { category: 'transcript' },
    );
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/category/i);
    expect(docsRepo.__docs).toHaveLength(0);
    // The rejected file must not be left on disk either.
    const stored = docsRepo.__lastCreateInput();
    expect(stored).toBeNull();
  });

  test('list responses expose category and is_active (no storage details)', async () => {
    await uploadTo(
      student1,
      1,
      { name: 'id.jpg', content: JPEG_BYTES, type: 'image/jpeg' },
      { category: 'national_id' },
    );
    const res = await request(app)
      .get('/api/applications/1/documents')
      .set(bearer(student1));

    expect(res.status).toBe(200);
    expect(res.body.documents[0]).toMatchObject({
      category: 'national_id',
      is_active: true,
    });
    expect(res.body.documents[0]).not.toHaveProperty('stored_name');
    expect(res.body.documents[0]).not.toHaveProperty('replaced_at');
  });
});

// ---------------------------------------------------------------------------
// Upload — rejections
// ---------------------------------------------------------------------------
describe('upload (rejected)', () => {
  test('unsupported file type (.txt) → 400', async () => {
    const res = await uploadTo(student1, 1, {
      name: 'notes.txt',
      content: Buffer.from('plain text'),
      type: 'text/plain',
    });
    expect(res.status).toBe(400);
    expect(docsRepo.__docs).toHaveLength(0);
  });

  test('claimed MIME type that does not match the extension → 400', async () => {
    const res = await uploadTo(student1, 1, {
      name: 'report.pdf',
      content: PDF_BYTES,
      type: 'image/png',
    });
    expect(res.status).toBe(400);
    expect(docsRepo.__docs).toHaveLength(0);
  });

  test('file whose actual bytes do not match the declared type → 400', async () => {
    const res = await uploadTo(student1, 1, {
      name: 'spoof.pdf', // claims PDF…
      content: PNG_BYTES, // …but contains PNG magic bytes
      type: 'application/pdf',
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/contents do not match/i);
    expect(docsRepo.__docs).toHaveLength(0);
    expect(docsRepo.__lastCreateInput()).toBeNull(); // rejected before insert
  });

  test('file exceeding 5 MB → 413', async () => {
    const tooBig = Buffer.alloc(5 * 1024 * 1024 + 1, 0x25); // starts with '%'
    const res = await uploadTo(student1, 1, {
      name: 'huge.pdf',
      content: tooBig,
      type: 'application/pdf',
    });
    expect(res.status).toBe(413);
    expect(docsRepo.__docs).toHaveLength(0);
  });

  test('empty file → 400', async () => {
    const res = await uploadTo(student1, 1, {
      name: 'empty.pdf',
      content: Buffer.alloc(0),
      type: 'application/pdf',
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/empty/i);
    expect(docsRepo.__docs).toHaveLength(0);
  });

  test('missing file field → 400', async () => {
    const res = await uploadTo(student1, 1, null);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/file is required/i);
  });

  test("student uploading to another student's application → 404", async () => {
    const res = await uploadTo(student1, 2, {
      name: 'sneak.pdf',
      content: PDF_BYTES,
      type: 'application/pdf',
    });
    expect(res.status).toBe(404);
    expect(docsRepo.__docs).toHaveLength(0);
  });

  test('upload to a nonexistent application → 404', async () => {
    const res = await uploadTo(student1, 999, {
      name: 'ghost.pdf',
      content: PDF_BYTES,
      type: 'application/pdf',
    });
    expect(res.status).toBe(404);
    expect(docsRepo.__docs).toHaveLength(0);
  });

  test('invalid application id → 400 (rejected before any file is stored)', async () => {
    const res = await uploadTo(student1, 'abc', {
      name: 'x.pdf',
      content: PDF_BYTES,
      type: 'application/pdf',
    });
    expect(res.status).toBe(400);
    expect(docsRepo.__lastCreateInput()).toBeNull();
  });

  test('database failure after storage → 500 and the orphaned file is removed', async () => {
    docsRepo.__failNextCreate();
    const res = await uploadTo(student1, 1, {
      name: 'doomed.pdf',
      content: PDF_BYTES,
      type: 'application/pdf',
    });
    expect(res.status).toBe(500);

    const stored = docsRepo.__lastCreateInput();
    expect(stored).not.toBeNull();
    // The file written by Multer must have been cleaned up.
    expect(fs.existsSync(path.join(config.uploadDir, stored.storedName))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// List
// ---------------------------------------------------------------------------
describe('list', () => {
  test('student lists documents of their own application', async () => {
    await uploadTo(student1, 1, {
      name: 'a.pdf',
      content: PDF_BYTES,
      type: 'application/pdf',
    });
    await uploadTo(student1, 1, {
      name: 'b.png',
      content: PNG_BYTES,
      type: 'image/png',
    });

    const res = await request(app)
      .get('/api/applications/1/documents')
      .set(bearer(student1));

    expect(res.status).toBe(200);
    expect(res.body.documents).toHaveLength(2);
    for (const doc of res.body.documents) {
      expect(doc).not.toHaveProperty('stored_name');
    }
    expect(res.body.documents.map((d: any) => d.original_name).sort()).toEqual([
      'a.pdf',
      'b.png',
    ]);
  });

  test("student listing another student's application → 404", async () => {
    const res = await request(app)
      .get('/api/applications/2/documents')
      .set(bearer(student1));
    expect(res.status).toBe(404);
  });

  test('registrar lists documents of any application', async () => {
    await uploadTo(student1, 1, {
      name: 'review-me.pdf',
      content: PDF_BYTES,
      type: 'application/pdf',
    });

    const res = await request(app)
      .get('/api/applications/1/documents')
      .set(bearer(registrar));

    expect(res.status).toBe(200);
    expect(res.body.documents).toHaveLength(1);
    expect(res.body.documents[0].original_name).toBe('review-me.pdf');
  });

  test('registrar listing a nonexistent application → 404', async () => {
    const res = await request(app)
      .get('/api/applications/999/documents')
      .set(bearer(registrar));
    expect(res.status).toBe(404);
  });

  test('list of an application with no documents → empty array', async () => {
    const res = await request(app)
      .get('/api/applications/1/documents')
      .set(bearer(student1));
    expect(res.status).toBe(200);
    expect(res.body.documents).toEqual([]);
  });

  test('invalid application id → 400', async () => {
    const res = await request(app)
      .get('/api/applications/abc/documents')
      .set(bearer(student1));
    expect(res.status).toBe(400);
  });
});

// ---------------------------------------------------------------------------
// Download
// ---------------------------------------------------------------------------
describe('download', () => {
  async function uploadFixture(
    token: string,
    appId: number,
    file: UploadFile,
  ): Promise<number> {
    const res = await uploadTo(token, appId, file);
    expect(res.status).toBe(201);
    return res.body.document.id as number;
  }

  test('owner student downloads the exact original bytes with correct headers', async () => {
    const id = await uploadFixture(student1, 1, {
      name: 'transcript.pdf',
      content: PDF_BYTES,
      type: 'application/pdf',
    });

    const res = await request(app)
      .get(`/api/documents/${id}/download`)
      .set(bearer(student1))
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      });

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('application/pdf');
    expect(res.headers['content-disposition']).toContain(
      'filename="transcript.pdf"',
    );
    expect(Buffer.from(res.body)).toEqual(PDF_BYTES);
  });

  test('registrar downloads a document for review', async () => {
    const id = await uploadFixture(student1, 1, {
      name: 'scan.png',
      content: PNG_BYTES,
      type: 'image/png',
    });

    const res = await request(app)
      .get(`/api/documents/${id}/download`)
      .set(bearer(registrar))
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      });

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('image/png');
    expect(Buffer.from(res.body)).toEqual(PNG_BYTES);
  });

  test("student downloading another student's document → 404", async () => {
    const id = await uploadFixture(student2, 2, {
      name: 'private.pdf',
      content: PDF_BYTES,
      type: 'application/pdf',
    });

    const res = await request(app)
      .get(`/api/documents/${id}/download`)
      .set(bearer(student1));
    expect(res.status).toBe(404);
  });

  test('nonexistent document id → 404', async () => {
    const res = await request(app)
      .get('/api/documents/9999/download')
      .set(bearer(student1));
    expect(res.status).toBe(404);
  });

  test('document id that is not a positive integer → 400', async () => {
    const res = await request(app)
      .get('/api/documents/abc/download')
      .set(bearer(student1));
    expect(res.status).toBe(400);
  });

  test('encoded path traversal in the document id → 400 (never touches the filesystem)', async () => {
    // '%2e%2e' decodes to '..' — rejected by parseId before any lookup.
    const res = await request(app)
      .get('/api/documents/%2e%2e/download')
      .set(bearer(student1));
    expect(res.status).toBe(400);
  });

  test('path traversal segment in the document id → 400', async () => {
    const res = await request(app)
      .get('/api/documents/..%2F..%2Fetc%2Fpasswd/download')
      .set(bearer(student1));
    expect(res.status).toBe(400);
  });

  test('row exists but the stored file was deleted → 404', async () => {
    const id = await uploadFixture(student1, 1, {
      name: 'gone.pdf',
      content: PDF_BYTES,
      type: 'application/pdf',
    });
    // Simulate a lost file on disk.
    const stored = docsRepo.__docs.find((d: any) => d.id === id);
    fs.unlinkSync(path.join(config.uploadDir, stored.stored_name));

    const res = await request(app)
      .get(`/api/documents/${id}/download`)
      .set(bearer(student1));
    expect(res.status).toBe(404);
    expect(res.body.error).toMatch(/file not found/i);
  });
});
