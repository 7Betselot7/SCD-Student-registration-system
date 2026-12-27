/**
 * Notification Component — shared types.
 *
 * Owns the `notifications` table rows (migration 001 + 004). In-app records
 * only: no email, SMS or other outbound channel exists in this component
 * (ARCHITECTURE §2.6).
 */

/** Raw row shape of the `notifications` table (owned by this component). */
export interface NotificationRow {
  id: number;
  user_id: number;
  type: string;
  message: string;
  application_id: number | null;
  is_read: boolean;
  created_at: Date | string;
  dedup_key: string | null;
}

/** API-facing projection — camelCase; never exposes the internal dedup key. */
export interface SafeNotification {
  id: number;
  userId: number;
  type: string;
  message: string;
  applicationId: number | null;
  isRead: boolean;
  createdAt: string;
}

/**
 * Input for the `notify()` port (ARCHITECTURE §2.6). `dedupKey` is required:
 * every event-driven notification derives a stable key from its payload, so
 * at-least-once redelivery of the same event is a no-op (migration 004).
 */
export interface NotifyInput {
  userId: number;
  type: string;
  message: string;
  applicationId?: number;
  dedupKey: string;
}

/**
 * Required interface `-O` (ARCHITECTURE §2.6): the registrar fan-out port of
 * the Authentication Component. Injected once in `app.ts` — this component
 * never imports the Auth repository and never queries the `users` table.
 */
export interface NotificationDependencies {
  /** Resolve every user id holding the given role ('registrar' here). */
  getUserIdsByRole: (role: 'registrar') => Promise<number[]>;
}
