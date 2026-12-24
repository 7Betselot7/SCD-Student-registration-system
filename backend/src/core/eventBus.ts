/**
 * Typed in-process EventBus — SHARED INFRASTRUCTURE, not a business component.
 *
 * Implements publish/subscribe exactly as documented in docs/ARCHITECTURE.md §4:
 * - synchronous dispatch (simplest reliable option for a modular monolith),
 * - handler exceptions are logged and never propagate to the publisher,
 * - event names and payload shapes are fixed by the EventMap contract (§4.1).
 *
 * Two delivery entry points (same subscription list, same contract):
 * - publish()      — fire-and-forget (existing callers: Application
 *                    Management, Review Workflow). Async handler rejections
 *                    are caught with .catch() so they never become
 *                    unhandled-promise rejections.
 * - publishAck()   — awaited delivery used by the Payment Adapter's outbox
 *                    dispatcher: resolves with { subscribed, acked } so the
 *                    caller can decide whether the event reached every
 *                    current subscriber (at-least-once delivery).
 *
 * Handlers may be synchronous or return a Promise. Subscriber (later task):
 * Notification. Tests may subscribe too.
 */

/** Contract for all application events (ARCHITECTURE §4.1). */
export interface EventMap {
  'application.submitted': {
    applicationId: number;
    userId: number;
    submittedAt: string;
  };
  'application.resubmitted': {
    applicationId: number;
    userId: number;
    resubmittedAt: string;
  };
  'review.decided': {
    applicationId: number;
    userId: number;
    decision: 'approve' | 'reject' | 'return';
    comment: string;
    decidedBy: number;
    decidedAt: string;
  };
  'payment.confirmed': {
    applicationId: number;
    userId: number;
    paymentId: number;
    amount: number;
    txId: string;
    confirmedAt: string;
  };
}

export type EventName = keyof EventMap;
/** A handler may do its work synchronously or return a promise. */
export type EventHandler<E extends EventName> = (
  payload: EventMap[E],
) => void | Promise<void>;

export interface EventBus {
  /**
   * FIRE-AND-FORGET publish: dispatches to current subscribers and returns
   * immediately. The caller gets no delivery confirmation and makes no
   * delivery guarantee — handler failures are logged, never surfaced, and
   * the event is never retried (used by Application Management and Review
   * Workflow, where a missed event is tolerated by design).
   */
  publish<E extends EventName>(event: E, payload: EventMap[E]): void;
  /**
   * AWAITED publish (used by the Payment Adapter's outbox dispatcher):
   * waits for every current handler and resolves with the number of current
   * subscribers and how many of them completed successfully. The outbox
   * treats `subscribed > 0 && acked === subscribed` as "delivered";
   * anything else is retried with backoff — at-least-once delivery, so
   * duplicate delivery is possible and handlers must be idempotent.
   * Handler errors are caught and logged; this never rejects for them.
   */
  publishAck<E extends EventName>(
    event: E,
    payload: EventMap[E],
  ): Promise<{ subscribed: number; acked: number }>;
  /**
   * Subscribe to an event. Returns an unsubscribe function.
   * Handler errors are caught and logged; they never break the publisher.
   */
  subscribe<E extends EventName>(event: E, handler: EventHandler<E>): () => void;
}

/** Runtime guard so typos fail loudly even from plain JavaScript callers. */
const EVENT_NAMES: readonly EventName[] = [
  'application.submitted',
  'application.resubmitted',
  'review.decided',
  'payment.confirmed',
];

function assertEventName(event: string): asserts event is EventName {
  if (!EVENT_NAMES.includes(event as EventName)) {
    throw new Error(`Unknown event: "${event}"`);
  }
}

// Internal storage uses the union payload type; the public API stays fully
// generic per event name (casts confined to this file).
type AnyEventHandler = (payload: EventMap[EventName]) => void | Promise<void>;

/** True when a handler returned a promise (async handler). */
function isPromise(value: unknown): value is Promise<unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

export function createEventBus(
  logger: Pick<Console, 'error'> = console,
): EventBus {
  const handlers = new Map<EventName, Set<AnyEventHandler>>();

  /** Snapshot the current subscriber list for one dispatch. */
  function subscribersOf(event: EventName): AnyEventHandler[] {
    const subscribers = handlers.get(event);
    return subscribers ? Array.from(subscribers) : [];
  }

  return {
    publish(event, payload) {
      assertEventName(event);
      for (const handler of subscribersOf(event)) {
        try {
          const result = handler(payload);
          // Async handlers: attach a rejection handler so a late failure is
          // logged instead of becoming an unhandled-promise rejection.
          if (isPromise(result)) {
            result.catch((err) => {
              logger.error(`EventBus handler failed for "${event}":`, err);
            });
          }
        } catch (err) {
          // ARCHITECTURE §4: failures are logged and never block the request.
          logger.error(`EventBus handler failed for "${event}":`, err);
        }
      }
    },

    async publishAck(event, payload) {
      assertEventName(event);
      const list = subscribersOf(event);
      if (list.length === 0) return { subscribed: 0, acked: 0 };
      let acked = 0;
      await Promise.all(
        list.map(async (handler) => {
          try {
            await handler(payload); // void → resolved; promise → awaited
            acked += 1;
          } catch (err) {
            logger.error(`EventBus handler failed for "${event}":`, err);
          }
        }),
      );
      return { subscribed: list.length, acked };
    },

    subscribe(event, handler) {
      assertEventName(event);
      let subscribers = handlers.get(event);
      if (!subscribers) {
        subscribers = new Set();
        handlers.set(event, subscribers);
      }
      const typed = handler as AnyEventHandler;
      subscribers.add(typed);
      return () => {
        subscribers?.delete(typed);
      };
    },
  };
}

/** Process-wide bus instance wired into components in later tasks. */
export const eventBus: EventBus = createEventBus();
