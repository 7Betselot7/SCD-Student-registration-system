/**
 * Notification Component — service.
 *
 * Responsibilities:
 *   - `notify()` internal port: persist one notification record,
 *   - map each §4.1 event payload to the correct recipient batch
 *     (message text + stable dedup key),
 *   - expose the four event handlers as `createNotificationHandlers(deps)`
 *     so the registrar fan-out port is injected in `app.ts` (never imported
 *     from Authentication's repository here).
 *
 * Delivery guarantees (ARCHITECTURE §4.1 + Task 8 refinement):
 *   - `payment.confirmed` runs on the AWAITED outbox path: the handler
 *     returns only after the row is committed, so `publishAck()` counts it
 *     as acked only after durable persistence; failures surface to the
 *     outbox dispatcher, which retries with backoff (at-least-once).
 *   - `application.submitted`, `application.resubmitted` and
 *     `review.decided` are published fire-and-forget: a handler failure is
 *     logged by the EventBus and never blocks or fails the originating
 *     business operation. NO automatic retry exists for these three events.
 *
 * Idempotency: every row carries a stable `dedup_key` derived from the event
 * payload; the repository inserts with ON CONFLICT DO NOTHING, so duplicate
 * delivery cannot create duplicate notifications.
 */
import { EventMap } from '../../core/eventBus';
import * as repository from './repository';
import { NotificationDependencies, NotificationRow, NotifyInput, SafeNotification } from './types';

/** Strip internal columns for API responses. */
export function toSafeNotification(row: NotificationRow): SafeNotification {
  return {
    id: row.id,
    userId: row.user_id,
    type: row.type,
    message: row.message,
    applicationId: row.application_id,
    isRead: row.is_read,
    createdAt: new Date(row.created_at).toISOString(),
  };
}

/**
 * `notify()` port (ARCHITECTURE §2.6) — persist a single notification.
 * Duplicate `dedupKey` → no-op (not an error); real DB failures reject.
 */
export async function notify(input: NotifyInput): Promise<void> {
  await repository.insertBatch([input]);
}

/** GET /api/notifications — caller-scoped list, newest first. */
export async function listForUser(userId: number): Promise<SafeNotification[]> {
  const rows = await repository.listByUser(userId);
  return rows.map(toSafeNotification);
}

/** GET /api/notifications/unread-count — caller-scoped count. */
export async function unreadCount(userId: number): Promise<number> {
  return repository.countUnread(userId);
}

/**
 * POST /api/notifications/:id/read — returns the updated row, or null when
 * the id does not exist OR belongs to someone else (both → 404; existence of
 * other users' notifications is never revealed).
 */
export async function markRead(
  id: number,
  userId: number,
): Promise<SafeNotification | null> {
  const row = await repository.markRead(id, userId);
  return row ? toSafeNotification(row) : null;
}

/**
 * POST /api/notifications/read-all — mark every unread row of the CALLER
 * read and return how many moved. Scoped to userId inside the UPDATE
 * (ownership), idempotent (repeat → 0), safe under concurrency (one
 * statement). Never touches another user's notifications.
 */
export async function markAllRead(userId: number): Promise<number> {
  return repository.markAllRead(userId);
}

// ---------------------------------------------------------------------------
// Event → notification mapping (ARCHITECTURE §4.1 contract table)
// ---------------------------------------------------------------------------

/** Decision-specific student message including the registrar's comment. */
function decidedMessage(
  decision: 'approve' | 'reject' | 'return',
  comment: string,
): string {
  const base =
    decision === 'approve'
      ? 'Application approved'
      : decision === 'reject'
        ? 'Application rejected'
        : 'Application returned for adjustment';
  const trimmed = comment.trim();
  return trimmed.length > 0 ? `${base}: ${trimmed}` : base;
}

/**
 * The four §4.1 handlers, closed over the injected registrar fan-out port.
 * Every handler AWAITS persistence before resolving (publishAck counts the
 * payment row only after it is durable).
 */
export function createNotificationHandlers(deps: NotificationDependencies) {
  async function submittedFanOut(
    payload: { applicationId: number; userId: number },
    studentMessage: string,
    registrarMessage: string,
    keyPrefix: string,
  ): Promise<void> {
    const registrarIds = await deps.getUserIdsByRole('registrar');
    const batch: NotifyInput[] = [
      {
        userId: payload.userId,
        type: keyPrefix,
        message: studentMessage,
        applicationId: payload.applicationId,
        dedupKey: `${keyPrefix}:${payload.applicationId}:student`,
      },
      ...registrarIds.map((registrarId) => ({
        userId: registrarId,
        type: keyPrefix,
        message: registrarMessage,
        applicationId: payload.applicationId,
        dedupKey: `${keyPrefix}:${payload.applicationId}:registrar:${registrarId}`,
      })),
    ];
    // ONE transaction: the whole fan-out lands atomically (all recipients or
    // none) and each row still deduplicates via ON CONFLICT.
    await repository.insertBatch(batch);
  }

  return {
    'application.submitted': async (
      payload: EventMap['application.submitted'],
    ): Promise<void> => {
      await submittedFanOut(
        payload,
        'Application submitted for review',
        'New application awaiting review',
        'application.submitted',
      );
    },

    'application.resubmitted': async (
      payload: EventMap['application.resubmitted'],
    ): Promise<void> => {
      await submittedFanOut(
        payload,
        'Application resubmitted',
        'Adjusted application resubmitted',
        'application.resubmitted',
      );
    },

    'review.decided': async (
      payload: EventMap['review.decided'],
    ): Promise<void> => {
      await notify({
        userId: payload.userId, // the STUDENT owner — the decided registrar already knows
        type: 'review.decided',
        message: decidedMessage(payload.decision, payload.comment),
        applicationId: payload.applicationId,
        // decidedAt distinguishes successive decisions on one application
        // (return → resubmit → decide again); redelivery repeats it verbatim.
        dedupKey: `review.decided:${payload.applicationId}:${payload.decision}:${payload.decidedAt}`,
      });
    },

    'payment.confirmed': async (
      payload: EventMap['payment.confirmed'],
    ): Promise<void> => {
      await notify({
        userId: payload.userId,
        type: 'payment.confirmed',
        message: 'Payment confirmed — registration complete',
        applicationId: payload.applicationId,
        // Mandated stable key (Task 7 contract): redelivery of the same
        // payment can never create a second notification.
        dedupKey: `payment.confirmed:${payload.paymentId}`,
      });
    },
  };
}
