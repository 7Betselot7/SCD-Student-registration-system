/** Application Management component shared types. */

/**
 * Persistent application status enum — exactly the values in
 * migrations/001_initial_schema.sql. There is deliberately NO
 * 'resubmitted' value: resubmission is an action recorded in history
 * (ARCHITECTURE §1).
 */
export type ApplicationStatus =
  | 'draft'
  | 'submitted'
  | 'needs_adjustment'
  | 'approved'
  | 'rejected'
  | 'payment_pending'
  | 'registered';

/** Raw row shape of the `applications` table (owned by this component). */
export interface ApplicationRow {
  id: number;
  student_id: number;
  status: ApplicationStatus;
  program_name: string;
  submitted_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

/** Raw row shape of `application_status_history` (owned by this component). */
export interface StatusHistoryRow {
  id: number;
  application_id: number;
  from_status: ApplicationStatus | null; // NULL on the first entry (created)
  to_status: ApplicationStatus;
  action: string; // create | submit | approve | reject | return | resubmit | ...
  actor_id: number | null;
  comment: string | null;
  created_at: Date | string;
}

/** Read filters for the getReportRows() port (Report Management, Task 9). */
export interface ReportFilters {
  status?: ApplicationStatus;
  /** Inclusive lower bound on applications.created_at (ISO date or datetime). */
  fromDate?: string;
  /** Inclusive upper bound on applications.created_at (ISO date or datetime). */
  toDate?: string;
}

/** The only client-editable field — everything else is protected. */
export interface UpdateApplicationInput {
  program_name?: unknown;
}
