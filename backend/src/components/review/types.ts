/**
 * Review Workflow component — shared types.
 *
 * A review decision maps to exactly one target status (ARCHITECTURE §4);
 * the state machine itself stays owned by Application Management.
 */
import type { ApplicationStatus } from '../applications';

/** The three registrar decisions accepted by the review endpoint. */
export type Decision = 'approve' | 'reject' | 'return';

export const DECISIONS: readonly Decision[] = ['approve', 'reject', 'return'];

/** Decision → target application status (ARCHITECTURE §4 mapping table). */
export const STATUS_BY_DECISION: Record<Decision, ApplicationStatus> = {
  approve: 'approved',
  reject: 'rejected',
  return: 'needs_adjustment',
};
