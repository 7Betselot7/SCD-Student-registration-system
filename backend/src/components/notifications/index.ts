/**
 * Notification Component — public interface (the component's "ball").
 *
 * Provided interface (ARCHITECTURE §2.6):
 *   - notificationsRouter : REST endpoints
 *       GET  /api/notifications
 *       GET  /api/notifications/unread-count
 *       POST /api/notifications/:id/read          (mark-as-read)
 *   - notify({ userId, type, message, applicationId?, dedupKey }) : internal port
 *   - subscribeNotificationHandlers(bus, deps) : wires the four §4.1 event
 *     handlers onto the shared EventBus (called once from app.ts)
 *
 * Required interface (sockets) `-O`:
 *   - core/EventBus: subscribe to application.submitted, application.resubmitted,
 *     review.decided, payment.confirmed (ARCHITECTURE §4.1)
 *   - o-Auth: `authenticate` middleware (HTTP) + the `getUserIdsByRole`
 *     registrar fan-out port — INJECTED through app.ts as `deps`; this
 *     component never imports the Auth repository nor queries `users`
 *   - notifications table via own repository (atomic fan-out batches,
 *     ON CONFLICT dedup for at-least-once payment delivery)
 *
 * No outbound channels (no email/SMS/paid services) — in-app records only.
 */
import type { EventBus } from '../../core/eventBus';
import { createNotificationHandlers } from './service';
import { NotificationDependencies } from './types';

export { notificationsRouter } from './routes';
export { notify, listForUser, unreadCount, markRead, toSafeNotification } from './service';
export type { NotificationDependencies, NotificationRow, NotifyInput, SafeNotification } from './types';

/**
 * Subscribe the four event handlers. Idempotent: repeated `createApp()`
 * calls in one process register the handlers only once, so no event can
 * fan out into duplicate handler runs. The port (`deps.getUserIdsByRole`)
 * is supplied by the composition root (app.ts), not imported here.
 */
let wired = false;

export function subscribeNotificationHandlers(
  bus: EventBus,
  deps: NotificationDependencies,
): void {
  if (wired) return;
  wired = true;
  const handlers = createNotificationHandlers(deps);
  bus.subscribe('application.submitted', handlers['application.submitted']);
  bus.subscribe('application.resubmitted', handlers['application.resubmitted']);
  bus.subscribe('review.decided', handlers['review.decided']);
  bus.subscribe('payment.confirmed', handlers['payment.confirmed']);
}
