/**
 * Report Management Component — shared types.
 *
 * Reports owns no table (migration 001): every row it exports comes from
 * Application Management's `getReportRows()` read port. These types only
 * describe the report surface itself.
 */
import type { ApplicationStatus } from '../applications';

/**
 * Raw query values as received by the HTTP routes (transport level only).
 * Semantic validation (status enum, date format, range) is owned by the
 * Applications `getReportRows()` port — Reports forwards these strings
 * unchanged and never re-validates them.
 */
export interface ReportQuery {
  status?: string;
  fromDate?: string;
  toDate?: string;
}

/**
 * The seven persistent application statuses — the canonical list used to
 * initialize `byStatus` so the summary always includes every status,
 * even when its count is zero.
 */
export const REPORTABLE_STATUSES = [
  'draft',
  'submitted',
  'needs_adjustment',
  'approved',
  'rejected',
  'payment_pending',
  'registered',
] as const;

/** All seven persistent statuses (never omits a key, zeros included). */
export type SummaryByStatus = Record<(typeof REPORTABLE_STATUSES)[number], number>;

/**
 * `GET /api/reports/summary` payload.
 * Invariant: `total === sum(byStatus)` over all seven statuses.
 */
export interface SummaryReport {
  total: number;
  byStatus: SummaryByStatus;
}
