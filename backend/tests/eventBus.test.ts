/**
 * Unit tests for the shared EventBus infrastructure (ARCHITECTURE §4).
 * Covers: delivery, fan-out, unsubscribe, error isolation, unknown events,
 * acceptance of all four documented event contracts (§4.1), async handlers
 * and publishAck() delivery acknowledgments (outbox dispatcher contract).
 */
import { createEventBus, EventMap } from '../src/core/eventBus';

describe('EventBus (core infrastructure)', () => {
  test('publish without subscribers does not throw', () => {
    const bus = createEventBus();
    expect(() =>
      bus.publish('application.submitted', {
        applicationId: 1,
        userId: 2,
        submittedAt: new Date().toISOString(),
      }),
    ).not.toThrow();
  });

  test('subscriber receives the published payload', () => {
    const bus = createEventBus();
    const seen: EventMap['application.submitted'][] = [];
    bus.subscribe('application.submitted', (p) => {
      seen.push(p);
    });

    const payload = { applicationId: 10, userId: 20, submittedAt: '2026-12-16T10:00:00.000Z' };
    bus.publish('application.submitted', payload);

    expect(seen).toEqual([payload]);
  });

  test('multiple subscribers all receive the same event (fan-out)', () => {
    const bus = createEventBus();
    const a = jest.fn();
    const b = jest.fn();
    bus.subscribe('review.decided', a);
    bus.subscribe('review.decided', b);

    bus.publish('review.decided', {
      applicationId: 1,
      userId: 2,
      decision: 'approve',
      comment: 'ok',
      decidedBy: 3,
      decidedAt: '2026-12-16T10:00:00.000Z',
    });

    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
  });

  test('unsubscribe stops further delivery', () => {
    const bus = createEventBus();
    const handler = jest.fn();
    const unsubscribe = bus.subscribe('payment.confirmed', handler);

    const payload = {
      applicationId: 1,
      userId: 2,
      paymentId: 3,
      amount: 100,
      txId: 'TX-TEST-1',
      confirmedAt: '2026-12-16T10:00:00.000Z',
    };
    bus.publish('payment.confirmed', payload);
    unsubscribe();
    bus.publish('payment.confirmed', payload);

    expect(handler).toHaveBeenCalledTimes(1);
  });

  test('a throwing handler never blocks the publisher or other handlers', () => {
    const errorLogger = { error: jest.fn() };
    const bus = createEventBus(errorLogger);
    const good = jest.fn();

    bus.subscribe('application.resubmitted', () => {
      throw new Error('handler exploded');
    });
    bus.subscribe('application.resubmitted', good);

    expect(() =>
      bus.publish('application.resubmitted', {
        applicationId: 1,
        userId: 2,
        resubmittedAt: '2026-12-16T10:00:00.000Z',
      }),
    ).not.toThrow();
    expect(good).toHaveBeenCalledTimes(1);
    expect(errorLogger.error).toHaveBeenCalledTimes(1);
  });

  test('publishing an unknown event name throws (contract enforcement)', () => {
    const bus = createEventBus();
    expect(() =>
      bus.publish('does.not.exist' as never, {} as never),
    ).toThrow(/Unknown event/);
    expect(() => bus.subscribe('nope' as never, () => undefined)).toThrow(
      /Unknown event/,
    );
  });

  test('all four documented event contracts are accepted', () => {
    const bus = createEventBus();
    const names = [
      'application.submitted',
      'application.resubmitted',
      'review.decided',
      'payment.confirmed',
    ] as const;

    for (const name of names) {
      expect(() =>
        bus.subscribe(name, () => undefined),
      ).not.toThrow();
    }
  });

  test('each event type delivers only its own subscribers', () => {
    const bus = createEventBus();
    const submitted = jest.fn();
    const decided = jest.fn();
    bus.subscribe('application.submitted', submitted);
    bus.subscribe('review.decided', decided);

    bus.publish('application.submitted', {
      applicationId: 1,
      userId: 2,
      submittedAt: '2026-12-16T10:00:00.000Z',
    });

    expect(submitted).toHaveBeenCalledTimes(1);
    expect(decided).not.toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------
  // Async handlers + publishAck (Payment Adapter outbox contract)
  // -------------------------------------------------------------------------
  const paymentPayload = {
    applicationId: 1,
    userId: 2,
    paymentId: 3,
    amount: 100,
    txId: 'TX-TEST-1',
    confirmedAt: '2026-12-16T10:00:00.000Z',
  };

  test('publishAck with no subscribers → { subscribed: 0, acked: 0 }', async () => {
    const bus = createEventBus();
    await expect(bus.publishAck('payment.confirmed', paymentPayload)).resolves.toEqual({
      subscribed: 0,
      acked: 0,
    });
  });

  test('publishAck awaits async handlers and counts them as acked', async () => {
    const bus = createEventBus();
    const seen: typeof paymentPayload[] = [];
    bus.subscribe('payment.confirmed', async (p) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      seen.push(p);
    });
    bus.subscribe('payment.confirmed', (p) => {
      seen.push(p); // sync handler counts too
    });

    const result = await bus.publishAck('payment.confirmed', paymentPayload);

    expect(result).toEqual({ subscribed: 2, acked: 2 });
    expect(seen).toHaveLength(2);
  });

  test('publishAck counts a rejected async handler as NOT acked and logs it', async () => {
    const errorLogger = { error: jest.fn() };
    const bus = createEventBus(errorLogger);
    const good = jest.fn();
    bus.subscribe('payment.confirmed', async () => {
      throw new Error('async handler exploded');
    });
    bus.subscribe('payment.confirmed', good);

    const result = await bus.publishAck('payment.confirmed', paymentPayload);

    expect(result).toEqual({ subscribed: 2, acked: 1 }); // failure visible to caller
    expect(good).toHaveBeenCalledTimes(1); // other handlers still ran
    expect(errorLogger.error).toHaveBeenCalledTimes(1);
  });

  test('publish with a rejecting async handler logs instead of an unhandled rejection', async () => {
    const errorLogger = { error: jest.fn() };
    const bus = createEventBus(errorLogger);
    bus.subscribe('payment.confirmed', async () => {
      throw new Error('late failure');
    });

    expect(() => bus.publish('payment.confirmed', paymentPayload)).not.toThrow();
    // The rejection handler attaches on a microtask — give it a turn.
    await new Promise((resolve) => setImmediate(resolve));
    expect(errorLogger.error).toHaveBeenCalledTimes(1);
  });

  test('publishAck never rejects for handler failures (safe for the dispatcher)', async () => {
    const bus = createEventBus({ error: () => undefined });
    bus.subscribe('payment.confirmed', () => {
      throw new Error('sync explosion');
    });
    bus.subscribe('payment.confirmed', async () => {
      throw new Error('async explosion');
    });

    await expect(bus.publishAck('payment.confirmed', paymentPayload)).resolves.toEqual({
      subscribed: 2,
      acked: 0,
    });
  });
});
