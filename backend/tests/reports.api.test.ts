/**
 * Report Management Component — API/integration tests (Supertest).
 *
 * Runs the real Express app (routes + service + middleware + error handling)
 * with an auto-mocked Applications repository — the REAL Applications filter
 * validation and the REAL ExcelJS workbook builder are exercised; no
 * PostgreSQL required.
 *
 * Covered: role gates (401/403/200), xlsx response headers + parseable body,
 * summary shape (all seven statuses, total = sum), filter forwarding with
 * date expansion, transport-level query parsing (empty strings, repeated
 * params) and propagated 400s.
 */
import request from 'supertest';
import type { Response as SuperagentResponse } from 'superagent';
import jwt from 'jsonwebtoken';
import ExcelJS from 'exceljs';

jest.mock('../src/components/applications/repository');

import { createApp } from '../src/app';
import * as repository from '../src/components/applications/repository';
import { REPORTABLE_STATUSES, REPORT_HEADERS } from '../src/components/reports';
import type { ApplicationRow } from '../src/components/applications';

const app = createApp();
const mockedRepo = repository as jest.Mocked<typeof repository>;

/** Tokens are crafted directly — authenticate() only verifies the JWT. */
function tokenFor(userId: number, role: 'student' | 'registrar'): string {
  return jwt.sign({ role }, process.env.JWT_SECRET!, {
    subject: String(userId),
    expiresIn: 3600,
  });
}

const student = tokenFor(1, 'student');
const registrar = tokenFor(9, 'registrar');
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

function appRow(overrides: Partial<ApplicationRow> = {}): ApplicationRow {
  return {
    id: 10,
    student_id: 1,
    status: 'draft',
    program_name: 'BSc Computer Science',
    submitted_at: null,
    created_at: new Date('2026-12-16T10:00:00Z'),
    updated_at: new Date('2026-12-16T10:00:00Z'),
    ...overrides,
  };
}

/** Collect the raw response body as a Buffer (xlsx is not JSON). */
const binaryParser = (
  res: SuperagentResponse,
  cb: (err: Error | null, body: any) => void,
): void => {
  const chunks: Buffer[] = [];
  res.on('data', (chunk: Buffer) => chunks.push(chunk));
  res.on('end', () => cb(null, Buffer.concat(chunks)));
};

async function loadSheet(data: Buffer): Promise<ExcelJS.Worksheet> {
  const workbook = new ExcelJS.Workbook();
  // exceljs typings resolve `Buffer` from their own non-generic @types/node.
  await workbook.xlsx.load(
    data as unknown as Parameters<ExcelJS.Xlsx['load']>[0],
  );
  return workbook.getWorksheet('Applications')!;
}

function getXlsx(token: string, query = ''): request.Test {
  return request(app)
    .get(`/api/reports/applications.xlsx${query}`)
    .set(bearer(token))
    .buffer(true)
    .parse(binaryParser);
}

beforeEach(() => {
  mockedRepo.getReportRows.mockReset();
});

// ---------------------------------------------------------------------------
// Authorization — registrar only (401 no token, 403 student, 200 registrar)
// ---------------------------------------------------------------------------

describe('authorization gates', () => {
  test('applications.xlsx: 401 without token, 403 for student, 200 registrar', async () => {
    mockedRepo.getReportRows.mockResolvedValue([]);

    await request(app).get('/api/reports/applications.xlsx').expect(401);

    const asStudent = await request(app)
      .get('/api/reports/applications.xlsx')
      .set(bearer(student))
      .expect(403);
    expect(asStudent.body.error).toMatch(/Forbidden/);

    await getXlsx(registrar).expect(200);
  });

  test('summary: 401 without token, 403 for student, 200 registrar', async () => {
    mockedRepo.getReportRows.mockResolvedValue([]);

    await request(app).get('/api/reports/summary').expect(401);

    const asStudent = await request(app)
      .get('/api/reports/summary')
      .set(bearer(student))
      .expect(403);
    expect(asStudent.body.error).toMatch(/Forbidden/);

    await request(app)
      .get('/api/reports/summary')
      .set(bearer(registrar))
      .expect(200);
  });
});

// ---------------------------------------------------------------------------
// Excel export endpoint
// ---------------------------------------------------------------------------

describe('GET /api/reports/applications.xlsx', () => {
  test('returns a workbook with xlsx headers and the expected rows', async () => {
    mockedRepo.getReportRows.mockResolvedValue([
      appRow({
        id: 1,
        status: 'submitted',
        program_name: 'BSc Software Engineering',
        submitted_at: new Date('2026-12-15T09:00:00Z'),
      }),
      appRow({ id: 2, student_id: 2, status: 'approved' }),
    ]);

    const res = await getXlsx(registrar).expect(200);

    expect(res.headers['content-type']).toContain(
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    expect(res.headers['content-disposition']).toBe(
      'attachment; filename="applications-report.xlsx"',
    );

    const sheet = await loadSheet(res.body as Buffer);
    expect((sheet.getRow(1).values as unknown[]).slice(1)).toEqual([
      ...REPORT_HEADERS,
    ]);
    expect((sheet.getRow(2).values as unknown[]).slice(1)).toEqual([
      1,
      1,
      'BSc Software Engineering',
      'submitted',
      '2026-12-15T09:00:00.000Z',
      '2026-12-16T10:00:00.000Z',
      '2026-12-16T10:00:00.000Z',
    ]);
    expect((sheet.getRow(3).values as unknown[]).slice(1)).toEqual([
      2,
      2,
      'BSc Computer Science',
      'approved',
      '',
      '2026-12-16T10:00:00.000Z',
      '2026-12-16T10:00:00.000Z',
    ]);
  });

  test('empty result → header-only workbook', async () => {
    mockedRepo.getReportRows.mockResolvedValue([]);

    const res = await getXlsx(registrar).expect(200);

    const sheet = await loadSheet(res.body as Buffer);
    expect((sheet.getRow(1).values as unknown[]).slice(1)).toEqual([
      ...REPORT_HEADERS,
    ]);
    expect(sheet.getRow(2).getCell(1).value ?? null).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Summary endpoint
// ---------------------------------------------------------------------------

describe('GET /api/reports/summary', () => {
  test('returns all seven statuses, zeros included, total = sum', async () => {
    mockedRepo.getReportRows.mockResolvedValue([
      appRow({ id: 1, status: 'draft' }),
      appRow({ id: 2, status: 'draft' }),
      appRow({ id: 3, status: 'registered' }),
    ]);

    const res = await request(app)
      .get('/api/reports/summary')
      .set(bearer(registrar))
      .expect(200);

    expect(Object.keys(res.body.byStatus).sort()).toEqual(
      [...REPORTABLE_STATUSES].sort(),
    );
    expect(res.body.byStatus.draft).toBe(2);
    expect(res.body.byStatus.registered).toBe(1);
    expect(res.body.byStatus.rejected).toBe(0);

    const sum = REPORTABLE_STATUSES.reduce(
      (acc, status) => acc + res.body.byStatus[status],
      0,
    );
    expect(res.body.total).toBe(sum);
    expect(res.body.total).toBe(3);
  });

  test('empty result → all-zero summary (total 0)', async () => {
    mockedRepo.getReportRows.mockResolvedValue([]);

    const res = await request(app)
      .get('/api/reports/summary')
      .set(bearer(registrar))
      .expect(200);

    expect(res.body.total).toBe(0);
    for (const status of REPORTABLE_STATUSES) {
      expect(res.body.byStatus[status]).toBe(0);
    }
  });
});

// ---------------------------------------------------------------------------
// Filter forwarding + transport-level query parsing
// ---------------------------------------------------------------------------

describe('filters', () => {
  test('date-only bounds reach the port expanded to the full UTC day', async () => {
    mockedRepo.getReportRows.mockResolvedValue([]);

    await request(app)
      .get('/api/reports/summary?status=draft&fromDate=2026-12-01&toDate=2026-12-02')
      .set(bearer(registrar))
      .expect(200);

    expect(mockedRepo.getReportRows).toHaveBeenCalledWith({
      status: 'draft',
      fromDate: '2026-12-01T00:00:00.000Z',
      toDate: '2026-12-02T23:59:59.999Z',
    });
  });

  test('empty-string params are treated as absent', async () => {
    mockedRepo.getReportRows.mockResolvedValue([]);

    await request(app)
      .get('/api/reports/summary?status=&fromDate=&toDate=')
      .set(bearer(registrar))
      .expect(200);

    expect(mockedRepo.getReportRows).toHaveBeenCalledWith({});
  });

  test('repeated (array) param → 400', async () => {
    const res = await request(app)
      .get('/api/reports/summary?status=draft&status=submitted')
      .set(bearer(registrar))
      .expect(400);
    expect(res.body.error).toMatch(/status/);

    await getXlsx(registrar, '?fromDate=2026-12-01&fromDate=2026-12-02').expect(400);
  });

  test('invalid status / date / range → 400 from the Applications port', async () => {
    mockedRepo.getReportRows.mockResolvedValue([]);

    const badStatus = await request(app)
      .get('/api/reports/summary?status=bogus')
      .set(bearer(registrar))
      .expect(400);
    expect(badStatus.body.error).toMatch(/Invalid status/);

    const badDate = await request(app)
      .get('/api/reports/summary?fromDate=not-a-date')
      .set(bearer(registrar))
      .expect(400);
    expect(badDate.body.error).toMatch(/Invalid fromDate/);

    const reversed = await request(app)
      .get('/api/reports/summary?fromDate=2026-12-10&toDate=2026-12-01')
      .set(bearer(registrar))
      .expect(400);
    expect(reversed.body.error).toMatch(/fromDate must not be after/);

    // The same validation applies to the export endpoint.
    await getXlsx(registrar, '?status=bogus').expect(400);

    expect(mockedRepo.getReportRows).not.toHaveBeenCalled();
  });

  test('unknown query params are ignored', async () => {
    mockedRepo.getReportRows.mockResolvedValue([]);

    await request(app)
      .get('/api/reports/summary?evil=1&sort=desc')
      .set(bearer(registrar))
      .expect(200);

    expect(mockedRepo.getReportRows).toHaveBeenCalledWith({});
  });
});
