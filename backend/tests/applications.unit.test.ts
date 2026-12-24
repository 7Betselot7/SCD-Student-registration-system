/**
 * Application Management Component — unit tests.
 * Covers: input validation, mass-assignment protection, ownership rules,
 * edit/submit/resubmit status gates, the COMPLETE state-machine transition
 * table (legal + illegal, `resubmitted` never a status), EventBus publishing
 * only after a successful write, and getReportRows filter handling.
 *
 * The repository is auto-mocked so no database is required.
 */
import { AppError } from '../src/core/errors';
import { eventBus } from '../src/core/eventBus';

jest.mock('../src/components/applications/repository');

import * as repository from '../src/components/applications/repository';
import {
  assertOwnership,
  changeStatus,
  create,
  get,
  getHistory,
  getById,
  getReportRows,
  isApplicationStatus,
  list,
  resubmit,
  submit,
  update,
} from '../src/components/applications/service';
import { ApplicationRow, ApplicationStatus } from '../src/components/applications/types';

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
  // Explicit resets: jest.config clearMocks only clears calls, not values.
  mockedRepo.create.mockReset();
  mockedRepo.findById.mockReset();
  mockedRepo.listByStudent.mockReset();
  mockedRepo.listAll.mockReset();
  mockedRepo.updateProgramName.mockReset();
  mockedRepo.applyTransition.mockReset();
  mockedRepo.listHistory.mockReset();
  mockedRepo.getReportRows.mockReset();
});

// ---------------------------------------------------------------------------
// Create — validation and mass-assignment protection
// ---------------------------------------------------------------------------

describe('create (draft)', () => {
  test('creates a draft for the authenticated student', async () => {
    mockedRepo.create.mockResolvedValue(appRow());

    const result = await create(1, { program_name: '  BSc Computer Science  ' });

    expect(result.status).toBe('draft');
    expect(mockedRepo.create).toHaveBeenCalledWith({
      studentId: 1,
      programName: 'BSc Computer Science', // trimmed
    });
  });

  test('ignores protected fields supplied in the body (no mass assignment)', async () => {
    mockedRepo.create.mockResolvedValue(appRow());

    await create(1, {
      program_name: 'MSc Software Engineering',
      student_id: 999, // must be ignored — identity comes from the token
      status: 'approved',
      id: 777,
      created_at: 'yesterday',
    } as Parameters<typeof create>[1]);

    expect(mockedRepo.create).toHaveBeenCalledWith({
      studentId: 1, // from req.user, not the body
      programName: 'MSc Software Engineering',
    });
  });

  test('rejects a missing program_name with 400', async () => {
    await expect(create(1, {})).rejects.toMatchObject({ statusCode: 400 });
    expect(mockedRepo.create).not.toHaveBeenCalled();
  });

  test('rejects an empty/whitespace program_name with 400', async () => {
    await expect(create(1, { program_name: '   ' })).rejects.toMatchObject({
      statusCode: 400,
    });
  });

  test('rejects a non-string program_name with 400', async () => {
    await expect(create(1, { program_name: 42 })).rejects.toMatchObject({
      statusCode: 400,
    });
  });

  test('rejects a program_name longer than 255 characters with 400', async () => {
    await expect(create(1, { program_name: 'x'.repeat(256) })).rejects.toMatchObject({
      statusCode: 400,
    });
  });
});

// ---------------------------------------------------------------------------
// Visibility / ownership
// ---------------------------------------------------------------------------

describe('ownership and visibility', () => {
  test('a student can read their own application', async () => {
    mockedRepo.findById.mockResolvedValue(appRow({ student_id: 1 }));
    await expect(get(10, 1, 'student')).resolves.toMatchObject({ id: 10 });
  });

  test("a student gets 404 for another student's application", async () => {
    mockedRepo.findById.mockResolvedValue(appRow({ student_id: 2 }));
    await expect(get(10, 1, 'student')).rejects.toMatchObject({
      statusCode: 404,
      message: 'Application not found',
    });
  });

  test('a missing application is 404', async () => {
    mockedRepo.findById.mockResolvedValue(null);
    await expect(get(999, 1, 'student')).rejects.toMatchObject({ statusCode: 404 });
  });

  test('a registrar can read any application', async () => {
    mockedRepo.findById.mockResolvedValue(appRow({ student_id: 42 }));
    await expect(get(10, 7, 'registrar')).resolves.toMatchObject({ id: 10 });
  });

  test('assertOwnership returns the row for the owner', async () => {
    mockedRepo.findById.mockResolvedValue(appRow({ student_id: 1 }));
    await expect(assertOwnership(10, 1)).resolves.toMatchObject({ student_id: 1 });
  });

  test('assertOwnership 404s for a non-owner', async () => {
    mockedRepo.findById.mockResolvedValue(appRow({ student_id: 2 }));
    await expect(assertOwnership(10, 1)).rejects.toMatchObject({ statusCode: 404 });
  });

  test('getById 404s when the row does not exist', async () => {
    mockedRepo.findById.mockResolvedValue(null);
    await expect(getById(999)).rejects.toMatchObject({ statusCode: 404 });
  });

  test('list() gives students only their own applications', async () => {
    mockedRepo.listByStudent.mockResolvedValue([appRow()]);
    await list(1, 'student');
    expect(mockedRepo.listByStudent).toHaveBeenCalledWith(1);
    expect(mockedRepo.listAll).not.toHaveBeenCalled();
  });

  test('list() gives registrars every application', async () => {
    mockedRepo.listAll.mockResolvedValue([appRow(), appRow({ id: 11 })]);
    await list(7, 'registrar');
    expect(mockedRepo.listAll).toHaveBeenCalled();
    expect(mockedRepo.listByStudent).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Edit
// ---------------------------------------------------------------------------

describe('update (edit)', () => {
  test('edits a draft application', async () => {
    mockedRepo.findById.mockResolvedValue(appRow({ status: 'draft' }));
    mockedRepo.updateProgramName.mockResolvedValue(
      appRow({ status: 'draft', program_name: 'Updated' }),
    );

    const result = await update(10, 1, { program_name: 'Updated' });

    expect(result.program_name).toBe('Updated');
    expect(mockedRepo.updateProgramName).toHaveBeenCalledWith(10, 'draft', 'Updated');
  });

  test('edits an application returned for adjustment', async () => {
    mockedRepo.findById.mockResolvedValue(appRow({ status: 'needs_adjustment' }));
    mockedRepo.updateProgramName.mockResolvedValue(
      appRow({ status: 'needs_adjustment', program_name: 'Fixed' }),
    );

    await expect(update(10, 1, { program_name: 'Fixed' })).resolves.toMatchObject({
      program_name: 'Fixed',
    });
    expect(mockedRepo.updateProgramName).toHaveBeenCalledWith(10, 'needs_adjustment', 'Fixed');
  });

  test.each<ApplicationStatus>([
    'submitted',
    'approved',
    'rejected',
    'payment_pending',
    'registered',
  ])('rejects an edit of an application in status %s with 409', async (status) => {
    mockedRepo.findById.mockResolvedValue(appRow({ status }));

    await expect(update(10, 1, { program_name: 'Nope' })).rejects.toMatchObject({
      statusCode: 409,
    });
    expect(mockedRepo.updateProgramName).not.toHaveBeenCalled();
  });

  test("cannot edit another student's application (404 before status check)", async () => {
    mockedRepo.findById.mockResolvedValue(appRow({ student_id: 2, status: 'draft' }));

    await expect(update(10, 1, { program_name: 'Nope' })).rejects.toMatchObject({
      statusCode: 404,
    });
    expect(mockedRepo.updateProgramName).not.toHaveBeenCalled();
  });

  test('rejects a missing program_name with 400', async () => {
    mockedRepo.findById.mockResolvedValue(appRow({ status: 'draft' }));

    await expect(update(10, 1, {})).rejects.toMatchObject({ statusCode: 400 });
    expect(mockedRepo.updateProgramName).not.toHaveBeenCalled();
  });

  test('maps a concurrent status change to 409', async () => {
    mockedRepo.findById.mockResolvedValue(appRow({ status: 'draft' }));
    mockedRepo.updateProgramName.mockResolvedValue(null); // guard failed

    await expect(update(10, 1, { program_name: 'X' })).rejects.toMatchObject({
      statusCode: 409,
    });
  });
});

// ---------------------------------------------------------------------------
// Submit / resubmit + EventBus
// ---------------------------------------------------------------------------

describe('submit', () => {
  const submittedRow = appRow({
    status: 'submitted',
    submitted_at: new Date('2026-12-16T12:00:00Z'),
  });

  test('draft → submitted with a submit history action', async () => {
    mockedRepo.findById.mockResolvedValue(appRow({ status: 'draft' }));
    mockedRepo.applyTransition.mockResolvedValue(submittedRow);

    const result = await submit(10, 1);

    expect(result.status).toBe('submitted');
    expect(mockedRepo.applyTransition).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 10,
        fromStatus: 'draft',
        toStatus: 'submitted',
        action: 'submit',
        actorId: 1,
        setsSubmittedAt: true,
      }),
    );
  });

  test('publishes application.submitted after a successful write', async () => {
    const spy = jest.fn();
    const unsub = eventBus.subscribe('application.submitted', spy);
    mockedRepo.findById.mockResolvedValue(appRow({ status: 'draft' }));
    mockedRepo.applyTransition.mockResolvedValue(submittedRow);

    await submit(10, 1);

    unsub();
    expect(spy).toHaveBeenCalledWith({
      applicationId: 10,
      userId: 1,
      submittedAt: '2026-12-16T12:00:00.000Z',
    });
  });

  test('does NOT publish when the transaction fails', async () => {
    const spy = jest.fn();
    const unsub = eventBus.subscribe('application.submitted', spy);
    mockedRepo.findById.mockResolvedValue(appRow({ status: 'draft' }));
    mockedRepo.applyTransition.mockRejectedValue(new Error('db down'));

    await expect(submit(10, 1)).rejects.toThrow('db down');
    unsub();
    expect(spy).not.toHaveBeenCalled();
  });

  test.each<ApplicationStatus>([
    'submitted',
    'needs_adjustment',
    'approved',
    'rejected',
    'payment_pending',
    'registered',
  ])('rejects submitting an application in status %s with 409', async (status) => {
    mockedRepo.findById.mockResolvedValue(appRow({ status }));

    await expect(submit(10, 1)).rejects.toMatchObject({ statusCode: 409 });
    expect(mockedRepo.applyTransition).not.toHaveBeenCalled();
  });

  test("cannot submit another student's application (404)", async () => {
    mockedRepo.findById.mockResolvedValue(appRow({ student_id: 2, status: 'draft' }));

    await expect(submit(10, 1)).rejects.toMatchObject({ statusCode: 404 });
    expect(mockedRepo.applyTransition).not.toHaveBeenCalled();
  });

  test('maps a lost optimistic-lock race to 409 without publishing', async () => {
    const spy = jest.fn();
    const unsub = eventBus.subscribe('application.submitted', spy);
    mockedRepo.findById.mockResolvedValue(appRow({ status: 'draft' }));
    mockedRepo.applyTransition.mockResolvedValue(null);

    await expect(submit(10, 1)).rejects.toMatchObject({ statusCode: 409 });
    unsub();
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('resubmit', () => {
  const resubmittedRow = appRow({
    status: 'submitted',
    submitted_at: new Date('2026-12-16T14:00:00Z'),
  });

  test('needs_adjustment → submitted with a resubmit history action', async () => {
    mockedRepo.findById.mockResolvedValue(appRow({ status: 'needs_adjustment' }));
    mockedRepo.applyTransition.mockResolvedValue(resubmittedRow);

    const result = await resubmit(10, 1);

    expect(result.status).toBe('submitted'); // NOT 'resubmitted'
    expect(mockedRepo.applyTransition).toHaveBeenCalledWith(
      expect.objectContaining({
        fromStatus: 'needs_adjustment',
        toStatus: 'submitted',
        action: 'resubmit',
        actorId: 1,
      }),
    );
  });

  test('publishes application.resubmitted after a successful write', async () => {
    const spy = jest.fn();
    const unsub = eventBus.subscribe('application.resubmitted', spy);
    mockedRepo.findById.mockResolvedValue(appRow({ status: 'needs_adjustment' }));
    mockedRepo.applyTransition.mockResolvedValue(resubmittedRow);

    await resubmit(10, 1);

    unsub();
    expect(spy).toHaveBeenCalledWith({
      applicationId: 10,
      userId: 1,
      resubmittedAt: '2026-12-16T14:00:00.000Z',
    });
  });

  test('does NOT publish when the transaction fails', async () => {
    const spy = jest.fn();
    const unsub = eventBus.subscribe('application.resubmitted', spy);
    mockedRepo.findById.mockResolvedValue(appRow({ status: 'needs_adjustment' }));
    mockedRepo.applyTransition.mockRejectedValue(new Error('db down'));

    await expect(resubmit(10, 1)).rejects.toThrow('db down');
    unsub();
    expect(spy).not.toHaveBeenCalled();
  });

  test.each<ApplicationStatus>([
    'draft',
    'submitted',
    'approved',
    'rejected',
    'payment_pending',
    'registered',
  ])('rejects resubmitting from status %s with 409', async (status) => {
    mockedRepo.findById.mockResolvedValue(appRow({ status }));

    await expect(resubmit(10, 1)).rejects.toMatchObject({ statusCode: 409 });
    expect(mockedRepo.applyTransition).not.toHaveBeenCalled();
  });

  test("cannot resubmit another student's application (404)", async () => {
    mockedRepo.findById.mockResolvedValue(appRow({ student_id: 2, status: 'needs_adjustment' }));

    await expect(resubmit(10, 1)).rejects.toMatchObject({ statusCode: 404 });
  });
});

// ---------------------------------------------------------------------------
// changeStatus — the COMPLETE transition table (ARCHITECTURE §1)
// ---------------------------------------------------------------------------

const ALL_STATUSES: ApplicationStatus[] = [
  'draft',
  'submitted',
  'needs_adjustment',
  'approved',
  'rejected',
  'payment_pending',
  'registered',
];

const LEGAL: Array<[ApplicationStatus, ApplicationStatus, string]> = [
  ['draft', 'submitted', 'submit'],
  ['submitted', 'approved', 'approve'],
  ['submitted', 'rejected', 'reject'],
  ['submitted', 'needs_adjustment', 'return'],
  ['needs_adjustment', 'submitted', 'resubmit'],
  ['approved', 'payment_pending', 'payment_initiated'],
  ['payment_pending', 'registered', 'payment_confirmed'],
  ['payment_pending', 'approved', 'payment_failed'],
];

const legalKeys = new Set(LEGAL.map(([from, to]) => `${from}>${to}`));
const ILLEGAL: Array<[ApplicationStatus, ApplicationStatus]> = ALL_STATUSES.flatMap((from) =>
  ALL_STATUSES.map((to) => [from, to] as [ApplicationStatus, ApplicationStatus]),
).filter(([from, to]) => !legalKeys.has(`${from}>${to}`));

describe('changeStatus — complete transition table', () => {
  test.each(LEGAL)('allows %s → %s (action %s)', async (from, to, action) => {
    mockedRepo.findById.mockResolvedValue(appRow({ status: from }));
    mockedRepo.applyTransition.mockResolvedValue(appRow({ status: to }));

    const result = await changeStatus(10, to, 'a reason', 7);

    expect(result.status).toBe(to);
    expect(mockedRepo.applyTransition).toHaveBeenCalledWith(
      expect.objectContaining({
        fromStatus: from,
        toStatus: to,
        action,
        actorId: 7,
        reason: 'a reason',
      }),
    );
  });

  // 49 total pairs − 8 legal = 41 illegal transitions, each must be a 409.
  test.each(ILLEGAL)('rejects %s → %s with 409', async (from, to) => {
    mockedRepo.findById.mockResolvedValue(appRow({ status: from }));

    await expect(changeStatus(10, to)).rejects.toMatchObject({ statusCode: 409 });
    expect(mockedRepo.applyTransition).not.toHaveBeenCalled();
  });

  test('never accepts "resubmitted" as a status (409)', async () => {
    mockedRepo.findById.mockResolvedValue(appRow({ status: 'draft' }));

    await expect(
      changeStatus(10, 'resubmitted' as unknown as ApplicationStatus),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(mockedRepo.applyTransition).not.toHaveBeenCalled();
  });

  test('the status enum itself contains no resubmitted value', () => {
    for (const status of ALL_STATUSES) {
      expect(isApplicationStatus(status)).toBe(true);
    }
    expect(isApplicationStatus('resubmitted')).toBe(false);
    expect(isApplicationStatus('')).toBe(false);
    expect(isApplicationStatus(42)).toBe(false);
  });

  test('404s when the application does not exist', async () => {
    mockedRepo.findById.mockResolvedValue(null);
    await expect(changeStatus(999, 'approved')).rejects.toMatchObject({ statusCode: 404 });
  });

  test('maps a lost optimistic-lock race to 409', async () => {
    mockedRepo.findById.mockResolvedValue(appRow({ status: 'submitted' }));
    mockedRepo.applyTransition.mockResolvedValue(null);
    await expect(changeStatus(10, 'approved')).rejects.toMatchObject({ statusCode: 409 });
  });
});

// ---------------------------------------------------------------------------
// History + report read port
// ---------------------------------------------------------------------------

describe('getHistory', () => {
  test('returns history for a visible application', async () => {
    const rows = [
      { id: 1, application_id: 10, from_status: null, to_status: 'draft' as const,
        action: 'create', actor_id: 1, comment: null, created_at: new Date() },
    ];
    mockedRepo.findById.mockResolvedValue(appRow());
    mockedRepo.listHistory.mockResolvedValue(rows);

    await expect(getHistory(10, 1, 'student')).resolves.toEqual(rows);
    expect(mockedRepo.listHistory).toHaveBeenCalledWith(10);
  });

  test("404s for another student's application", async () => {
    mockedRepo.findById.mockResolvedValue(appRow({ student_id: 2 }));
    await expect(getHistory(10, 1, 'student')).rejects.toMatchObject({ statusCode: 404 });
    expect(mockedRepo.listHistory).not.toHaveBeenCalled();
  });
});

describe('getReportRows (read port for Report Management)', () => {
  test('passes no filters through unchanged', async () => {
    mockedRepo.getReportRows.mockResolvedValue([]);
    await getReportRows({});
    expect(mockedRepo.getReportRows).toHaveBeenCalledWith({});
  });

  test('passes a status filter through', async () => {
    mockedRepo.getReportRows.mockResolvedValue([]);
    await getReportRows({ status: 'submitted' });
    expect(mockedRepo.getReportRows).toHaveBeenCalledWith({ status: 'submitted' });
  });

  test('expands date-only filters to full UTC days', async () => {
    mockedRepo.getReportRows.mockResolvedValue([]);
    await getReportRows({ fromDate: '2026-12-01', toDate: '2026-12-16' });
    expect(mockedRepo.getReportRows).toHaveBeenCalledWith({
      fromDate: '2026-12-01T00:00:00.000Z',
      toDate: '2026-12-16T23:59:59.999Z',
    });
  });

  test('rejects an unknown status filter with 400', async () => {
    await expect(
      getReportRows({ status: 'resubmitted' as ApplicationStatus }),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(mockedRepo.getReportRows).not.toHaveBeenCalled();
  });

  test('rejects an unparsable date filter with 400', async () => {
    await expect(getReportRows({ fromDate: 'not-a-date' })).rejects.toMatchObject({
      statusCode: 400,
    });
  });

  test('rejects fromDate after toDate with 400', async () => {
    await expect(
      getReportRows({ fromDate: '2026-12-16', toDate: '2026-12-01' }),
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  test('rejects a date range that is empty after normalization with 400', async () => {
    await expect(
      getReportRows({ fromDate: '2026-12-16T12:00:00Z', toDate: '2026-12-16T11:00:00Z' }),
    ).rejects.toMatchObject({ statusCode: 400 });
  });
});

// ---------------------------------------------------------------------------
// Error type sanity (consistent application errors)
// ---------------------------------------------------------------------------

describe('error shape', () => {
  test('every thrown application error is an AppError with a 4xx status', async () => {
    mockedRepo.findById.mockResolvedValue(null);
    expect.assertions(2);
    try {
      await getById(999);
    } catch (err) {
      expect(err).toBeInstanceOf(AppError);
      expect((err as AppError).statusCode).toBe(404);
    }
  });
});
