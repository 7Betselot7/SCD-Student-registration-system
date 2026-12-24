/**
 * Application Management Component — persistence layer.
 * Owns the `applications` and `application_status_history` tables; no other
 * component writes them directly. All SQL is parameterized.
 */
import { query, withTransaction } from '../../core/db';
import {
  ApplicationRow,
  ApplicationStatus,
  ReportFilters,
  StatusHistoryRow,
} from './types';

const APP_COLUMNS =
  'id, student_id, status, program_name, submitted_at, created_at, updated_at';

const HISTORY_COLUMNS =
  'id, application_id, from_status, to_status, action, actor_id, comment, created_at';

export interface CreateApplicationInput {
  studentId: number;
  programName: string;
}

export interface TransitionInput {
  id: number;
  fromStatus: ApplicationStatus;
  toStatus: ApplicationStatus;
  /** History action derived by the service (submit, resubmit, approve, ...). */
  action: string;
  actorId: number | null;
  reason?: string;
  /** True when the target status is `submitted` (sets submitted_at). */
  setsSubmittedAt: boolean;
}

/**
 * Create a draft application and its `create` history entry atomically.
 * The status is always 'draft' — never taken from client input.
 */
export async function create(input: CreateApplicationInput): Promise<ApplicationRow> {
  return withTransaction(async (client) => {
    const { rows } = await client.query<ApplicationRow>(
      `INSERT INTO applications (student_id, status, program_name)
       VALUES ($1, 'draft', $2)
       RETURNING ${APP_COLUMNS}`,
      [input.studentId, input.programName],
    );
    const application = rows[0];

    await client.query(
      `INSERT INTO application_status_history
         (application_id, from_status, to_status, action, actor_id, comment)
       VALUES ($1, NULL, 'draft', 'create', $2, NULL)`,
      [application.id, input.studentId],
    );
    return application;
  });
}

/** Find one application by primary key (no access control here). */
export async function findById(id: number): Promise<ApplicationRow | null> {
  const { rows } = await query<ApplicationRow>(
    `SELECT ${APP_COLUMNS} FROM applications WHERE id = $1`,
    [id],
  );
  return rows[0] ?? null;
}

/** Applications owned by one student, newest first. */
export async function listByStudent(studentId: number): Promise<ApplicationRow[]> {
  const { rows } = await query<ApplicationRow>(
    `SELECT ${APP_COLUMNS} FROM applications
     WHERE student_id = $1
     ORDER BY created_at DESC, id DESC`,
    [studentId],
  );
  return rows;
}

/** All applications (registrar view). */
export async function listAll(): Promise<ApplicationRow[]> {
  const { rows } = await query<ApplicationRow>(
    `SELECT ${APP_COLUMNS} FROM applications
     ORDER BY created_at DESC, id DESC`,
  );
  return rows;
}

/**
 * Update program_name, but only while the row is still in an editable status.
 * The status guard lives in SQL so a concurrent transition cannot be ignored.
 * Returns null when the row is missing or no longer editable.
 */
export async function updateProgramName(
  id: number,
  expectedStatus: ApplicationStatus,
  programName: string,
): Promise<ApplicationRow | null> {
  const { rows } = await query<ApplicationRow>(
    `UPDATE applications
        SET program_name = $3, updated_at = now()
      WHERE id = $1 AND status = $2
      RETURNING ${APP_COLUMNS}`,
    [id, expectedStatus, programName],
  );
  return rows[0] ?? null;
}

/**
 * Apply a status transition and append the history entry in one transaction.
 * The `WHERE status = fromStatus` guard makes the write optimistic-concurrency
 * safe: returns null if another request changed the status first.
 */
export async function applyTransition(
  input: TransitionInput,
): Promise<ApplicationRow | null> {
  return withTransaction(async (client) => {
    const { rows } = await client.query<ApplicationRow>(
      `UPDATE applications
          SET status = $2,
              updated_at = now(),
              submitted_at = CASE WHEN $4::boolean THEN now() ELSE submitted_at END
        WHERE id = $1 AND status = $3
        RETURNING ${APP_COLUMNS}`,
      [input.id, input.toStatus, input.fromStatus, input.setsSubmittedAt],
    );
    if (rows.length === 0) return null; // missing row or concurrent change
    const application = rows[0];

    await client.query(
      `INSERT INTO application_status_history
         (application_id, from_status, to_status, action, actor_id, comment)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        application.id,
        input.fromStatus,
        input.toStatus,
        input.action,
        input.actorId,
        input.reason ?? null,
      ],
    );
    return application;
  });
}

/** Full status history for one application, oldest first. */
export async function listHistory(applicationId: number): Promise<StatusHistoryRow[]> {
  const { rows } = await query<StatusHistoryRow>(
    `SELECT ${HISTORY_COLUMNS} FROM application_status_history
     WHERE application_id = $1
     ORDER BY id ASC`,
    [applicationId],
  );
  return rows;
}

/**
 * Read port for Report Management (ARCHITECTURE §2.2) — status and/or
 * created_at date-range filters, all optional and parameterized.
 */
export async function getReportRows(filters: ReportFilters): Promise<ApplicationRow[]> {
  const { rows } = await query<ApplicationRow>(
    `SELECT ${APP_COLUMNS} FROM applications
      WHERE ($1::application_status IS NULL OR status = $1::application_status)
        AND ($2::timestamptz IS NULL OR created_at >= $2::timestamptz)
        AND ($3::timestamptz IS NULL OR created_at <= $3::timestamptz)
      ORDER BY created_at ASC, id ASC`,
    [filters.status ?? null, filters.fromDate ?? null, filters.toDate ?? null],
  );
  return rows;
}
