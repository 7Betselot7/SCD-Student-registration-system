/**
 * Report Management Component — PostgreSQL integration verification.
 *
 * Verifies the REAL implementation end to end: actual HTTP endpoints, real
 * Applications `getReportRows()` port (validation + SQL), real ExcelJS
 * workbook, real createApp() wiring — no mocks.
 *
 * Prerequisite: the local PostgreSQL container must be running and
 * migrations applied (`npm run migrate`). NOT part of `npm test`; run with:
 *
 *   npm run test:integration
 *
 * Data policy: creates uniquely identified synthetic rows only (registrar,
 * student, four applications) and deletes exactly those rows afterwards —
 * existing project data is never modified or deleted.
 *
 * NOTE: other integration files run in parallel against the same database,
 * so every assertion is membership- or >=-based — never an exact global total.
 */
import request from 'supertest';
import bcrypt from 'bcrypt';
import { randomUUID } from 'crypto';
import ExcelJS from 'exceljs';
import type { Response as SuperagentResponse } from 'superagent';

import { createApp } from '../src/app';
import { query, closePool } from '../src/core/db';
import { REPORTABLE_STATUSES, REPORT_HEADERS } from '../src/components/reports';
import { completeStudentProfile, seedRequiredDocuments } from './onboarding-fixtures';

const app = createApp();

// Unique per run so every created row can be identified and removed safely.
const runId = `${Date.now()}-${randomUUID().slice(0, 8)}`;
const studentEmail = `itest-report-student-${runId}@test.local`;
const registrarEmail = `itest-report-registrar-${runId}@test.local`;
const PASSWORD = 'Ireport-pw-2026'; // synthetic, test-only

const program = (label: string) => `ITest Report ${label} ${runId}`;
// Stage 1 submission gate: only verified-catalogue program names may be
// submitted. The draft window is never gated, so it keeps its unique label;
// the three submitted windows each use a distinct catalogue name (all
// assertions are scoped to this run's student + status, so shared catalogue
// values across parallel runs are harmless).
const DRAFT_PROGRAM = program('Draft');
const SUBMITTED_PROGRAM = 'Architecture';
const REJECTED_PROGRAM = 'Biotechnology';
const APPROVED_PROGRAM = 'Geology';

let studentId: number | null = null;
let registrarId: number | null = null;
/** Application ids created by THIS run (for targeted cleanup). */
const applicationIds: number[] = [];
let studentToken = '';
let registrarToken = '';

/** Window covering exactly this run's creations (±5 s clock skew safety). */
let t0 = '';
let t1 = '';

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

/** Collect the raw response body as a Buffer (xlsx is not JSON). */
const binaryParser = (
  res: SuperagentResponse,
  cb: (err: Error | null, body: any) => void,
): void => {
  const chunks: Buffer[] = [];
  res.on('data', (chunk: Buffer) => chunks.push(chunk));
  res.on('end', () => cb(null, Buffer.concat(chunks)));
};

function getXlsx(token: string, query_: Record<string, string>): request.Test {
  return request(app)
    .get('/api/reports/applications.xlsx')
    .query(query_)
    .set(bearer(token))
    .buffer(true)
    .parse(binaryParser);
}

async function sheetRows(data: Buffer): Promise<unknown[][]> {
  const workbook = new ExcelJS.Workbook();
  // exceljs typings resolve `Buffer` from their own non-generic @types/node.
  await workbook.xlsx.load(
    data as unknown as Parameters<ExcelJS.Xlsx['load']>[0],
  );
  const sheet = workbook.getWorksheet('Applications')!;
  const rows: unknown[][] = [];
  sheet.eachRow((row) => {
    rows.push((row.values as unknown[]).slice(1));
  });
  return rows;
}

/** Create a draft application through the real API and remember its id. */
async function createDraft(programName: string): Promise<number> {
  const created = await request(app)
    .post('/api/applications')
    .set(bearer(studentToken))
    .send({ program_name: programName });
  expect(created.status).toBe(201);
  const id = created.body.application.id as number;
  applicationIds.push(id);
  // Stage 1 gate: seed the two required documents right away (harmless for
  // the draft window, one place to cover all four windows).
  await seedRequiredDocuments(id, studentId as number);
  return id;
}

beforeAll(async () => {
  // 1. Registrar inserted directly (the register endpoint only creates
  //    students); synthetic bcrypt hash, no project credentials involved.
  const hash = await bcrypt.hash(PASSWORD, 4);
  const registrar = await query<{ id: number }>(
    `INSERT INTO users (email, password_hash, full_name, role)
     VALUES ($1, $2, $3, 'registrar')
     RETURNING id`,
    [registrarEmail, hash, 'ITest Report Registrar'],
  );
  registrarId = registrar.rows[0].id;

  // 2. Student through the actual API; real logins for both roles.
  const register = await request(app)
    .post('/api/auth/register')
    .send({ email: studentEmail, password: PASSWORD, name: 'ITest Report Student' });
  expect(register.status).toBe(201);
  studentId = register.body.user.id;
  // Stage 1 gate: a complete profile is required before any submit below.
  await completeStudentProfile(studentId as number);

  const studentLogin = await request(app)
    .post('/api/auth/login')
    .send({ email: studentEmail, password: PASSWORD });
  expect(studentLogin.status).toBe(200);
  studentToken = studentLogin.body.token;

  const registrarLogin = await request(app)
    .post('/api/auth/login')
    .send({ email: registrarEmail, password: PASSWORD });
  expect(registrarLogin.status).toBe(200);
  registrarToken = registrarLogin.body.token;

  // 3. Window start — everything created below must fall inside [t0, t1].
  t0 = new Date(Date.now() - 5000).toISOString();

  // 4. Four applications in distinct statuses, all through the real API.
  await createDraft(DRAFT_PROGRAM); // draft (no further action)

  const submittedId = await createDraft(SUBMITTED_PROGRAM);
  const submitRes = await request(app)
    .post(`/api/applications/${submittedId}/submit`)
    .set(bearer(studentToken));
  expect(submitRes.status).toBe(200);

  const rejectedId = await createDraft(REJECTED_PROGRAM);
  await request(app)
    .post(`/api/applications/${rejectedId}/submit`)
    .set(bearer(studentToken))
    .expect(200);
  const rejectRes = await request(app)
    .post(`/api/applications/${rejectedId}/review`)
    .set(bearer(registrarToken))
    .send({ decision: 'reject', comment: 'synthetic integration rejection' });
  expect(rejectRes.status).toBe(200);

  const approvedId = await createDraft(APPROVED_PROGRAM);
  await request(app)
    .post(`/api/applications/${approvedId}/submit`)
    .set(bearer(studentToken))
    .expect(200);
  const approveRes = await request(app)
    .post(`/api/applications/${approvedId}/review`)
    .set(bearer(registrarToken))
    .send({ decision: 'approve' });
  expect(approveRes.status).toBe(200);

  t1 = new Date(Date.now() + 5000).toISOString();
});

afterAll(async () => {
  // Remove ONLY this run's rows, in FK-safe order. Fan-out rows may belong
  // to OTHER registrar accounts (every registrar is notified), so they are
  // cleaned by application_id first — notifications.application_id is
  // ON DELETE SET NULL and would otherwise survive the application delete.
  try {
    const userIds = [studentId, registrarId].filter(
      (v): v is number => v !== null,
    );
    if (applicationIds.length > 0) {
      await query(
        'DELETE FROM notifications WHERE application_id = ANY($1::bigint[])',
        [applicationIds],
      );
    }
    if (userIds.length > 0) {
      await query('DELETE FROM notifications WHERE user_id = ANY($1::bigint[])', [
        userIds,
      ]);
    }
    if (applicationIds.length > 0) {
      // application_status_history cascades ON DELETE CASCADE.
      await query('DELETE FROM applications WHERE id = ANY($1::bigint[])', [
        applicationIds,
      ]);
    }
    if (userIds.length > 0) {
      await query('DELETE FROM users WHERE id = ANY($1::bigint[])', [userIds]);
    }
  } finally {
    await closePool();
  }
});

test('real 401/403 gates on both report endpoints', async () => {
  // No token → 401 on both endpoints.
  await request(app).get('/api/reports/summary').expect(401);
  await request(app).get('/api/reports/applications.xlsx').expect(401);

  // A valid STUDENT token → 403 on both endpoints.
  await request(app)
    .get('/api/reports/summary')
    .set(bearer(studentToken))
    .expect(403);
  await request(app)
    .get('/api/reports/applications.xlsx')
    .set(bearer(studentToken))
    .expect(403);
});

test('summary over this run’s window: all seven statuses, >= counts, total = sum', async () => {
  const res = await request(app)
    .get('/api/reports/summary')
    .query({ fromDate: t0, toDate: t1 })
    .set(bearer(registrarToken))
    .expect(200);

  const { total, byStatus } = res.body;

  // All seven persistent statuses are present, even zero-count ones.
  expect(Object.keys(byStatus).sort()).toEqual([...REPORTABLE_STATUSES].sort());

  // This run created one application in each of these statuses; parallel
  // integration files may add more → >= only, never exact globals.
  expect(byStatus.draft).toBeGreaterThanOrEqual(1);
  expect(byStatus.submitted).toBeGreaterThanOrEqual(1);
  expect(byStatus.rejected).toBeGreaterThanOrEqual(1);
  expect(byStatus.approved).toBeGreaterThanOrEqual(1);

  // total is exactly the sum of the seven counts.
  const sum = REPORTABLE_STATUSES.reduce(
    (acc, status) => acc + byStatus[status],
    0,
  );
  expect(total).toBe(sum);
  expect(total).toBeGreaterThanOrEqual(4);
});

test('status-filtered summary counts only that status', async () => {
  const res = await request(app)
    .get('/api/reports/summary')
    .query({ status: 'draft', fromDate: t0, toDate: t1 })
    .set(bearer(registrarToken))
    .expect(200);

  expect(res.body.byStatus.draft).toBeGreaterThanOrEqual(1);
  // With a status filter the port returns only matching rows — every other
  // status must be zero in the aggregate.
  for (const status of REPORTABLE_STATUSES) {
    if (status !== 'draft') expect(res.body.byStatus[status]).toBe(0);
  }
  expect(res.body.total).toBe(res.body.byStatus.draft);
});

test('xlsx export: draft window contains our draft row, not the submitted one', async () => {
  const res = await getXlsx(registrarToken, {
    status: 'draft',
    fromDate: t0,
    toDate: t1,
  }).expect(200);

  expect(res.headers['content-type']).toContain(
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  );
  expect(res.headers['content-disposition']).toBe(
    'attachment; filename="applications-report.xlsx"',
  );

  const rows = await sheetRows(res.body as Buffer);
  expect(rows[0]).toEqual([...REPORT_HEADERS]); // exactly the seven fields

  const mine = rows.slice(1).filter((row) => row[1] === studentId);
  expect(mine.length).toBeGreaterThanOrEqual(1);
  expect(mine.some((row) => row[2] === DRAFT_PROGRAM && row[3] === 'draft')).toBe(
    true,
  );
  expect(mine.some((row) => row[2] === SUBMITTED_PROGRAM)).toBe(false);
  expect(mine.some((row) => row[2] === REJECTED_PROGRAM)).toBe(false);
  expect(mine.some((row) => row[2] === APPROVED_PROGRAM)).toBe(false);
});

test('xlsx export: submitted window shows the inverse', async () => {
  const res = await getXlsx(registrarToken, {
    status: 'submitted',
    fromDate: t0,
    toDate: t1,
  }).expect(200);

  const rows = await sheetRows(res.body as Buffer);
  expect(rows[0]).toEqual([...REPORT_HEADERS]);

  const mine = rows.slice(1).filter((row) => row[1] === studentId);
  expect(mine.some((row) => row[2] === SUBMITTED_PROGRAM && row[3] === 'submitted')).toBe(
    true,
  );
  expect(mine.some((row) => row[2] === DRAFT_PROGRAM)).toBe(false);
});

test('real invalid filters → 400 through the live port', async () => {
  const badStatus = await request(app)
    .get('/api/reports/summary')
    .query({ status: 'bogus' })
    .set(bearer(registrarToken))
    .expect(400);
  expect(badStatus.body.error).toMatch(/Invalid status/);

  const reversed = await request(app)
    .get('/api/reports/summary')
    .query({ fromDate: '2026-12-10', toDate: '2026-12-01' })
    .set(bearer(registrarToken))
    .expect(400);
  expect(reversed.body.error).toMatch(/fromDate must not be after/);
});
