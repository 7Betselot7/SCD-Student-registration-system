/**
 * Notification Component — persistence layer.
 * Owns ALL reads/writes of the `notifications` table; no other component
 * touches it directly (ARCHITECTURE §6 ownership rule).
 */
import { query, withTransaction } from '../../core/db';
import { NotificationRow, NotifyInput } from './types';

/**
 * Persist a batch of notifications atomically — one transaction, all rows or
 * none (used for the student + registrar fan-out of `application.submitted`
 * and `application.resubmitted`).
 *
 * Idempotency: each insert uses ON CONFLICT (dedup_key) DO NOTHING, so a
 * duplicate event delivery (payment outbox is at-least-once) inserts nothing
 * and is not an error. Multiple rows of one batch may also repeat a key —
 * later duplicates are skipped the same way.
 */
export async function insertBatch(inputs: NotifyInput[]): Promise<void> {
  if (inputs.length === 0) return;
  await withTransaction(async (client) => {
    for (const input of inputs) {
      await client.query(
        `INSERT INTO notifications (user_id, type, message, application_id, dedup_key)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (dedup_key) DO NOTHING`,
        [
          input.userId,
          input.type,
          input.message,
          input.applicationId ?? null,
          input.dedupKey,
        ],
      );
    }
  });
}

/** All notifications of one user, newest first (caller identity is the filter). */
export async function listByUser(userId: number): Promise<NotificationRow[]> {
  const { rows } = await query<NotificationRow>(
    `SELECT id, user_id, type, message, application_id, is_read, created_at, dedup_key
       FROM notifications
      WHERE user_id = $1
      ORDER BY created_at DESC, id DESC`,
    [userId],
  );
  return rows;
}

/** Unread count for one user. */
export async function countUnread(userId: number): Promise<number> {
  const { rows } = await query<{ count: number }>(
    `SELECT COUNT(*)::int AS count
       FROM notifications
      WHERE user_id = $1 AND is_read = false`,
    [userId],
  );
  return rows[0].count;
}

/**
 * Mark one notification read — scoped to the owner in the WHERE clause, so
 * another user's id matches no row and null is returned (404 at the edge).
 * Re-reading an already-read row simply returns it (idempotent).
 */
export async function markRead(
  id: number,
  userId: number,
): Promise<NotificationRow | null> {
  const { rows } = await query<NotificationRow>(
    `UPDATE notifications
        SET is_read = true
      WHERE id = $1 AND user_id = $2
      RETURNING id, user_id, type, message, application_id, is_read, created_at, dedup_key`,
    [id, userId],
  );
  return rows[0] ?? null;
}

/**
 * Mark EVERY unread notification of one user read — the user_id filter is
 * part of the UPDATE itself, so other users' rows can never be touched.
 * Idempotent by construction (a second call matches zero rows → 0) and a
 * single statement (no partial application). Returns how many rows moved.
 */
export async function markAllRead(userId: number): Promise<number> {
  const { rowCount } = await query(
    `UPDATE notifications
        SET is_read = true
      WHERE user_id = $1 AND is_read = false`,
    [userId],
  );
  return rowCount ?? 0;
}
