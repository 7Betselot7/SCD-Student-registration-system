/**
 * Application Management Component — service layer.
 *
 * Owns the application state machine (ARCHITECTURE §1):
 *   - students: create draft, edit draft/needs_adjustment, submit, resubmit
 *   - the full transition table (incl. later review/payment moves) is enforced
 *     by the changeStatus() port used by Review and Payment components
 *   - status writes + history rows happen in one transaction; EventBus events
 *     are published only after that transaction succeeds
 *
 * Identity always comes from the authenticated principal (req.user) — never
 * from the request body.
 */
import type { Role } from '../auth';
import { eventBus } from '../../core/eventBus';
import { AppError } from '../../core/errors';
import * as repository from './repository';
import {
  ApplicationRow,
  ApplicationStatus,
  ReportFilters,
  StatusHistoryRow,
} from './types';

/** All persistent statuses — must match the DB enum (no 'resubmitted'). */
const STATUSES: readonly ApplicationStatus[] = [
  'draft',
  'submitted',
  'needs_adjustment',
  'approved',
  'rejected',
  'payment_pending',
  'registered',
];

/**
 * The complete legal transition table (ARCHITECTURE §1).
 * rejected and registered are final; everything else is listed explicitly.
 */
const ALLOWED_TRANSITIONS: Record<ApplicationStatus, readonly ApplicationStatus[]> = {
  draft: ['submitted'],
  submitted: ['approved', 'rejected', 'needs_adjustment'],
  needs_adjustment: ['submitted'],
  approved: ['payment_pending'],
  payment_pending: ['registered', 'approved'],
  rejected: [],
  registered: [],
};

/** History action for each legal transition (schema comment, §001 migration). */
const ACTION_BY_TRANSITION: Record<string, string> = {
  'draft>submitted': 'submit',
  'submitted>approved': 'approve',
  'submitted>rejected': 'reject',
  'submitted>needs_adjustment': 'return',
  'needs_adjustment>submitted': 'resubmit',
  'approved>payment_pending': 'payment_initiated',
  'payment_pending>registered': 'payment_confirmed',
  'payment_pending>approved': 'payment_failed',
};

/** Statuses a student may edit (Task 3 rule). */
const EDITABLE_STATUSES: readonly ApplicationStatus[] = ['draft', 'needs_adjustment'];

export function isApplicationStatus(value: unknown): value is ApplicationStatus {
  return typeof value === 'string' && (STATUSES as readonly string[]).includes(value);
}

function validateProgramName(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new AppError('program_name is required', 400);
  }
  const trimmed = value.trim();
  if (trimmed.length > 255) {
    throw new AppError('program_name must be at most 255 characters', 400);
  }
  return trimmed;
}

function toIso(value: Date | string | null | undefined): string {
  if (value === null || value === undefined) return new Date().toISOString();
  return new Date(value).toISOString();
}

/**
 * Load an application for an HTTP caller:
 * students only ever see their own rows (404 otherwise — never reveal
 * whether another student's id exists); registrars may see every row.
 */
async function loadVisible(
  id: number,
  userId: number,
  role: Role,
): Promise<ApplicationRow> {
  const application = await repository.findById(id);
  if (!application || (role === 'student' && application.student_id !== userId)) {
    throw new AppError('Application not found', 404);
  }
  return application;
}

function actionFor(from: ApplicationStatus, to: ApplicationStatus): string {
  const action = ACTION_BY_TRANSITION[`${from}>${to}`];
  if (!action) {
    // Unreachable for validated transitions — indicates a table bug.
    throw new Error(`No history action defined for ${from} → ${to}`);
  }
  return action;
}

/** Write the transition + history row; returns the updated application. */
async function runTransition(
  app: ApplicationRow,
  toStatus: ApplicationStatus,
  actorId: number | null,
  reason?: string,
): Promise<ApplicationRow> {
  const updated = await repository.applyTransition({
    id: app.id,
    fromStatus: app.status,
    toStatus,
    action: actionFor(app.status, toStatus),
    actorId,
    reason,
    setsSubmittedAt: toStatus === 'submitted',
  });
  if (!updated) {
    // Optimistic-lock failure: the row changed between read and write.
    throw new AppError('Application was modified by another request', 409);
  }
  return updated;
}

// ---------------------------------------------------------------------------
// Provided HTTP operations
// ---------------------------------------------------------------------------

/** Create a draft for the authenticated student. */
export async function create(
  studentId: number,
  input: { program_name?: unknown },
): Promise<ApplicationRow> {
  // Only program_name is read — student_id, status, id, timestamps in the
  // body are ignored (mass-assignment protection).
  const programName = validateProgramName(input.program_name);
  return repository.create({ studentId, programName });
}

/** List applications: students get their own, registrars get all. */
export async function list(userId: number, role: Role): Promise<ApplicationRow[]> {
  return role === 'registrar'
    ? repository.listAll()
    : repository.listByStudent(userId);
}

/** Retrieve one application (ownership enforced for students). */
export async function get(id: number, userId: number, role: Role): Promise<ApplicationRow> {
  return loadVisible(id, userId, role);
}

/** Edit program_name while the application is draft or needs_adjustment. */
export async function update(
  id: number,
  userId: number,
  input: { program_name?: unknown },
): Promise<ApplicationRow> {
  const app = await assertOwnership(id, userId);
  if (!EDITABLE_STATUSES.includes(app.status)) {
    throw new AppError(
      `Application can no longer be edited in status "${app.status}"`,
      409,
    );
  }
  const programName = validateProgramName(input.program_name);
  const updated = await repository.updateProgramName(app.id, app.status, programName);
  if (!updated) {
    throw new AppError('Application was modified by another request', 409);
  }
  return updated;
}

/** draft → submitted (student action); publishes application.submitted. */
export async function submit(id: number, userId: number): Promise<ApplicationRow> {
  const app = await assertOwnership(id, userId);
  if (app.status !== 'draft') {
    throw new AppError(
      `Only draft applications can be submitted (current status: "${app.status}")`,
      409,
    );
  }
  const updated = await runTransition(app, 'submitted', userId);
  // Published only after the transaction committed (ARCHITECTURE §4).
  eventBus.publish('application.submitted', {
    applicationId: updated.id,
    userId: updated.student_id,
    submittedAt: toIso(updated.submitted_at ?? updated.updated_at),
  });
  return updated;
}

/**
 * needs_adjustment → submitted (resubmission). Records the `resubmit`
 * history action and publishes `application.resubmitted`; the current
 * status becomes `submitted` — never `resubmitted` (ARCHITECTURE §1).
 */
export async function resubmit(id: number, userId: number): Promise<ApplicationRow> {
  const app = await assertOwnership(id, userId);
  if (app.status !== 'needs_adjustment') {
    throw new AppError(
      `Only applications returned for adjustment can be resubmitted ` +
        `(current status: "${app.status}")`,
      409,
    );
  }
  const updated = await runTransition(app, 'submitted', userId);
  eventBus.publish('application.resubmitted', {
    applicationId: updated.id,
    userId: updated.student_id,
    resubmittedAt: toIso(updated.submitted_at ?? updated.updated_at),
  });
  return updated;
}

/** Status history (oldest first) for an application the caller may see. */
export async function getHistory(
  id: number,
  userId: number,
  role: Role,
): Promise<StatusHistoryRow[]> {
  await loadVisible(id, userId, role);
  return repository.listHistory(id);
}

// ---------------------------------------------------------------------------
// Internal ports (consumed by Review, Payment, Documents, Reports)
// ---------------------------------------------------------------------------

/**
 * Internal port `changeStatus(id, nextStatus, reason?, actorId?)` — the ONLY
 * way other components move an application through the state machine.
 * Enforces the full transition table; writes status + history atomically.
 * Does NOT publish events (each owning component publishes its own).
 */
export async function changeStatus(
  id: number,
  nextStatus: ApplicationStatus,
  reason?: string,
  actorId?: number,
): Promise<ApplicationRow> {
  const app = await getById(id);
  if (!isApplicationStatus(nextStatus) || !ALLOWED_TRANSITIONS[app.status].includes(nextStatus)) {
    throw new AppError(`Invalid status transition: ${app.status} → ${String(nextStatus)}`, 409);
  }
  return runTransition(app, nextStatus, actorId ?? null, reason);
}

/** Internal port `getById(id)` — 404 when missing; no ownership check. */
export async function getById(id: number): Promise<ApplicationRow> {
  const application = await repository.findById(id);
  if (!application) {
    throw new AppError('Application not found', 404);
  }
  return application;
}

/**
 * Internal port `assertOwnership(id, userId)` — used by Document Management
 * before accepting an upload. 404 for both "missing" and "not yours".
 */
export async function assertOwnership(id: number, userId: number): Promise<ApplicationRow> {
  const application = await repository.findById(id);
  if (!application || application.student_id !== userId) {
    throw new AppError('Application not found', 404);
  }
  return application;
}

/**
 * Internal port `getReportRows(filters)` — read interface for Report
 * Management; no other component queries the applications table.
 * Filters are optional; date-only values expand to the full UTC day.
 */
export async function getReportRows(filters: ReportFilters): Promise<ApplicationRow[]> {
  const status = filters.status;
  if (status !== undefined && !isApplicationStatus(status)) {
    throw new AppError(`Invalid status filter: ${String(status)}`, 400);
  }
  const fromDate = normalizeDate(filters.fromDate, 'fromDate');
  const toDate = normalizeDate(filters.toDate, 'toDate');
  if (fromDate && toDate && fromDate > toDate) {
    throw new AppError('fromDate must not be after toDate', 400);
  }
  return repository.getReportRows({
    ...(status !== undefined ? { status } : {}),
    ...(fromDate !== undefined ? { fromDate } : {}),
    ...(toDate !== undefined ? { toDate } : {}),
  });
}

function normalizeDate(
  value: string | null | undefined,
  name: 'fromDate' | 'toDate',
): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) {
    throw new AppError(`Invalid ${name} filter`, 400);
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    // Date-only: cover the whole UTC day inclusively.
    return name === 'fromDate' ? `${value}T00:00:00.000Z` : `${value}T23:59:59.999Z`;
  }
  return new Date(value).toISOString();
}
