/**
 * Review Workflow component — service.
 *
 * Registrar decisions: approve / reject / return-for-adjustment.
 *
 * Component boundaries:
 *   - requires Authentication (`Role` types; HTTP middleware lives in routes)
 *   - requires Application Management (`getById`, `changeStatus` ports) —
 *     ALL status writes and history rows go through changeStatus; this
 *     component never touches the applications or history tables itself
 *   - publishes `review.decided` on core/EventBus only AFTER the status
 *     change transaction has committed
 *
 * The "only submitted applications may be reviewed" precondition is this
 * component's own boundary rule; the transition table remains enforced by
 * Application Management (no duplicated state machine).
 */
import { eventBus } from '../../core/eventBus';
import { AppError } from '../../core/errors';
import * as applications from '../applications';
import { DECISIONS, Decision, STATUS_BY_DECISION } from './types';

/** Reject anything that is not one of the three known decisions. */
function validateDecision(input: unknown): Decision {
  if (typeof input !== 'string' || !(DECISIONS as readonly string[]).includes(input)) {
    throw new AppError('Invalid decision. Allowed: approve, reject, return', 400);
  }
  return input as Decision;
}

/** Maximum review comment length (validated in the service layer). */
export const MAX_COMMENT_LENGTH = 2000;

/**
 * Comment rules:
 *   - must be a string when present (400 otherwise)
 *   - trimmed of leading/trailing whitespace; the trimmed value is what
 *     gets stored (history) and published (event)
 *   - `return` requires a non-empty comment after trimming (400)
 *   - at most MAX_COMMENT_LENGTH characters after trimming (400)
 *   - approve/reject with an omitted or whitespace-only comment
 *     normalizes to null → stored as NULL in status history
 *
 * Returns the normalized history comment: `string | null`.
 */
function validateComment(decision: Decision, input: unknown): string | null {
  if (input !== undefined && input !== null && typeof input !== 'string') {
    throw new AppError('comment must be a string', 400);
  }
  const trimmed = typeof input === 'string' ? input.trim() : '';

  if (decision === 'return' && trimmed.length === 0) {
    throw new AppError(
      'A non-empty comment is required when returning an application',
      400,
    );
  }
  if (trimmed.length > MAX_COMMENT_LENGTH) {
    throw new AppError(
      `comment must be at most ${MAX_COMMENT_LENGTH} characters`,
      400,
    );
  }
  if (decision === 'return') return trimmed; // non-empty by the check above
  return trimmed.length > 0 ? trimmed : null;
}

function toIso(value: Date | string | null | undefined): string {
  if (value === null || value === undefined) return new Date().toISOString();
  return new Date(value).toISOString();
}

/**
 * Internal port `decide(applicationId, decision, comment, decidedBy)`
 * (ARCHITECTURE §4). `decidedBy` is always the authenticated registrar id
 * supplied by the route — never a request-body value.
 *
 * Flow: validate input (400) → load application (404) → require
 * `submitted` (409) → changeStatus port (atomic status + history write,
 * 409 on illegal transition / concurrent change) → publish `review.decided`.
 */
export async function decide(
  applicationId: number,
  decisionInput: unknown,
  commentInput: unknown,
  decidedBy: number,
): Promise<applications.ApplicationRow> {
  const decision = validateDecision(decisionInput);
  const comment = validateComment(decision, commentInput);

  const application = await applications.getById(applicationId); // 404 when missing
  if (application.status !== 'submitted') {
    throw new AppError(
      `Only submitted applications can be reviewed (current status: "${application.status}")`,
      409,
    );
  }

  const updated = await applications.changeStatus(
    applicationId,
    STATUS_BY_DECISION[decision],
    comment ?? undefined, // null → undefined → NULL in status history
    decidedBy,
  );

  // Published only after the status change committed (ARCHITECTURE §4);
  // if changeStatus threw above, execution never reaches this line.
  eventBus.publish('review.decided', {
    applicationId: updated.id,
    userId: updated.student_id,
    decision,
    comment: comment ?? '', // EventMap contract: comment is always a string
    decidedBy,
    decidedAt: toIso(updated.updated_at),
  });
  return updated;
}
