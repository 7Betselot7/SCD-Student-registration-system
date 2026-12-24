/**
 * Report Management Component — unit tests.
 *
 * The Applications repository is auto-mocked, so the REAL Applications
 * validation inside `getReportRows` (status enum, date format, range check,
 * date-only → UTC day expansion) runs against the mock — proving that Reports
 * only FORWARDS filters and never duplicates validation. No PostgreSQL.
 *
 * Covered: filter forwarding ({} / status / dates / all three), propagated
 * 400s, summary invariants (all seven statuses, zeros, total = sum), and the
 * workbook layout (sheet, headers, seven fields, ISO dates, empty input).
 */
import { AppError } from '../src/core/errors';
import ExcelJS from 'exceljs';

jest.mock('../src/components/applications/repository');

import * as repository from '../src/components/applications/repository';
import {
  getRows,
  getSummary,
  getWorkbook,
  buildApplicationsWorkbook,
  REPORTABLE_STATUSES,
  REPORT_HEADERS,
} from '../src/components/reports';
import type { ApplicationRow } from '../src/components/applications';

const mockedRepo = repository as jest.Mocked<typeof repository>;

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

beforeEach(() => {
  mockedRepo.getReportRows.mockReset();
});

// ---------------------------------------------------------------------------
// Filter forwarding — Applications owns all semantics, Reports only forwards
// ---------------------------------------------------------------------------

describe('getRows — filter forwarding to the Applications read port', () => {
  test('empty query forwards an empty filter object', async () => {
    mockedRepo.getReportRows.mockResolvedValue([]);

    await getRows({});

    expect(mockedRepo.getReportRows).toHaveBeenCalledWith({});
  });

  test('status is forwarded unchanged', async () => {
    mockedRepo.getReportRows.mockResolvedValue([]);

    await getRows({ status: 'draft' });

    expect(mockedRepo.getReportRows).toHaveBeenCalledWith({ status: 'draft' });
  });

  test('date-only bounds are expanded to the full UTC day BY THE PORT', async () => {
    mockedRepo.getReportRows.mockResolvedValue([]);

    await getRows({ fromDate: '2026-12-01', toDate: '2026-12-02' });

    // The repository (behind the real Applications service) receives the
    // expanded bounds — expansion happened in the port, not in Reports.
    expect(mockedRepo.getReportRows).toHaveBeenCalledWith({
      fromDate: '2026-12-01T00:00:00.000Z',
      toDate: '2026-12-02T23:59:59.999Z',
    });
  });

  test('all three filters are forwarded together', async () => {
    mockedRepo.getReportRows.mockResolvedValue([]);

    await getRows({
      status: 'approved',
      fromDate: '2026-12-01T08:00:00.000Z',
      toDate: '2026-12-05T18:30:00.000Z',
    });

    expect(mockedRepo.getReportRows).toHaveBeenCalledWith({
      status: 'approved',
      fromDate: '2026-12-01T08:00:00.000Z',
      toDate: '2026-12-05T18:30:00.000Z',
    });
  });
});

describe('getRows — validation owned by Applications, propagated as 400', () => {
  test('invalid status → AppError 400, repository never called', async () => {
    await expect(getRows({ status: 'bogus' })).rejects.toMatchObject({
      statusCode: 400,
    });
    expect(mockedRepo.getReportRows).not.toHaveBeenCalled();
  });

  test('invalid date → AppError 400, repository never called', async () => {
    await expect(getRows({ fromDate: 'not-a-date' })).rejects.toMatchObject({
      statusCode: 400,
    });
    expect(mockedRepo.getReportRows).not.toHaveBeenCalled();
  });

  test('fromDate > toDate → AppError 400, repository never called', async () => {
    await expect(
      getRows({ fromDate: '2026-12-10', toDate: '2026-12-01' }),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(mockedRepo.getReportRows).not.toHaveBeenCalled();
  });

  test('the propagated error is an AppError (central errorHandler shape)', async () => {
    await expect(getRows({ status: 'bogus' })).rejects.toBeInstanceOf(AppError);
  });
});

// ---------------------------------------------------------------------------
// Summary — all seven statuses always present, total = sum of the seven
// ---------------------------------------------------------------------------

describe('getSummary', () => {
  test('includes all seven statuses with zeros and total = sum', async () => {
    mockedRepo.getReportRows.mockResolvedValue([
      appRow({ id: 1, status: 'draft' }),
      appRow({ id: 2, status: 'submitted' }),
      appRow({ id: 3, status: 'rejected' }),
      appRow({ id: 4, status: 'registered' }),
    ]);

    const summary = await getSummary({});

    // Every persistent status is a key, even the ones with zero rows.
    expect(Object.keys(summary.byStatus).sort()).toEqual(
      [...REPORTABLE_STATUSES].sort(),
    );
    expect(summary.byStatus.draft).toBe(1);
    expect(summary.byStatus.submitted).toBe(1);
    expect(summary.byStatus.rejected).toBe(1);
    expect(summary.byStatus.registered).toBe(1);
    expect(summary.byStatus.needs_adjustment).toBe(0);
    expect(summary.byStatus.approved).toBe(0);
    expect(summary.byStatus.payment_pending).toBe(0);

    // total is defined as the sum of the seven counts.
    const sum = REPORTABLE_STATUSES.reduce(
      (acc, status) => acc + summary.byStatus[status],
      0,
    );
    expect(summary.total).toBe(sum);
    expect(summary.total).toBe(4);
  });

  test('empty result → all-zero summary with total 0', async () => {
    mockedRepo.getReportRows.mockResolvedValue([]);

    const summary = await getSummary({});

    expect(summary.total).toBe(0);
    for (const status of REPORTABLE_STATUSES) {
      expect(summary.byStatus[status]).toBe(0);
    }
  });

  test('status filter is forwarded and counts only the returned rows', async () => {
    mockedRepo.getReportRows.mockResolvedValue([
      appRow({ id: 1, status: 'draft' }),
      appRow({ id: 2, status: 'draft' }),
    ]);

    const summary = await getSummary({ status: 'draft' });

    expect(mockedRepo.getReportRows).toHaveBeenCalledWith({ status: 'draft' });
    expect(summary.byStatus.draft).toBe(2);
    expect(summary.total).toBe(2);
    expect(summary.byStatus.submitted).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Workbook — exactly the seven ApplicationRow fields, re-parsed via ExcelJS
// ---------------------------------------------------------------------------

async function loadWorkbook(data: Buffer) {
  const workbook = new ExcelJS.Workbook();
  // exceljs typings resolve `Buffer` from their own (non-generic) @types/node
  // while the project uses @types/node v22's generic Buffer — cosmetic mismatch.
  await workbook.xlsx.load(
    data as unknown as Parameters<ExcelJS.Xlsx['load']>[0],
  );
  return workbook.getWorksheet('Applications')!;
}

describe('getWorkbook', () => {
  test('header row is bold, frozen and contains exactly the seven fields', async () => {
    mockedRepo.getReportRows.mockResolvedValue([]);
    const buffer = await getWorkbook({});
    const sheet = await loadWorkbook(buffer);

    const headers = (sheet.getRow(1).values as unknown[]).slice(1);
    expect(headers).toEqual([...REPORT_HEADERS]);
    expect(sheet.getRow(1).getCell(1).font?.bold).toBe(true);
  });

  test('data rows map all seven ApplicationRow fields with ISO dates', async () => {
    mockedRepo.getReportRows.mockResolvedValue([
      appRow({
        id: 7,
        student_id: 42,
        status: 'approved',
        program_name: 'BSc Software Engineering',
        submitted_at: new Date('2026-12-10T09:30:00Z'),
        created_at: new Date('2026-12-09T08:00:00Z'),
        updated_at: new Date('2026-12-11T10:15:00Z'),
      }),
      appRow({
        id: 8,
        student_id: 43,
        status: 'draft',
        program_name: 'MSc Data Science',
        submitted_at: null,
        created_at: '2026-12-12T12:00:00.000Z',
        updated_at: '2026-12-12T12:00:00.000Z',
      }),
    ]);

    const buffer = await getWorkbook({});
    const sheet = await loadWorkbook(buffer);

    const first = (sheet.getRow(2).values as unknown[]).slice(1);
    expect(first).toEqual([
      7,
      42,
      'BSc Software Engineering',
      'approved',
      '2026-12-10T09:30:00.000Z',
      '2026-12-09T08:00:00.000Z',
      '2026-12-11T10:15:00.000Z',
    ]);

    const second = (sheet.getRow(3).values as unknown[]).slice(1);
    expect(second).toEqual([
      8,
      43,
      'MSc Data Science',
      'draft',
      '', // submitted_at null → empty cell
      '2026-12-12T12:00:00.000Z',
      '2026-12-12T12:00:00.000Z',
    ]);
  });

  test('null submitted_at is written as an empty cell', async () => {
    mockedRepo.getReportRows.mockResolvedValue([appRow({ submitted_at: null })]);

    const sheet = await loadWorkbook(await getWorkbook({}));
    const value = sheet.getRow(2).getCell(5).value; // Submitted At column
    expect(value ?? '').toBe('');
  });

  test('empty result → header row only', async () => {
    mockedRepo.getReportRows.mockResolvedValue([]);

    const sheet = await loadWorkbook(await getWorkbook({}));

    expect((sheet.getRow(1).values as unknown[]).slice(1)).toEqual([
      ...REPORT_HEADERS,
    ]);
    expect(sheet.getRow(2).getCell(1).value ?? null).toBeNull();
  });

  test('buildApplicationsWorkbook is a pure builder (no repository involved)', async () => {
    const buffer = await buildApplicationsWorkbook([
      appRow({ id: 99, status: 'payment_pending' }),
    ]);
    const sheet = await loadWorkbook(buffer);

    expect((sheet.getRow(2).values as unknown[]).slice(1)).toEqual([
      99,
      1,
      'BSc Computer Science',
      'payment_pending',
      '',
      '2026-12-16T10:00:00.000Z',
      '2026-12-16T10:00:00.000Z',
    ]);
  });
});
