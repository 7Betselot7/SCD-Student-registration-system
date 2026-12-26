/**
 * Notification Component — unit tests (event payload → notification record).
 *
 * Runs the REAL handler mapping and the REAL EventBus (fresh instance per
 * test) with an in-memory notifications repository — no PostgreSQL required.
 *
 * Covered: ARCHITECTURE §4.1 recipient/message/dedup-key mapping for all
 * four events, atomic single-batch fan-out, duplicate delivery dedup
 * (payment outbox is at-least-once), delivery guarantees (awaited ack for
 * payment.confirmed; fire-and-forget logging for the other three) and the
 * idempotent subscribeNotificationHandlers wiring.
 */
import { createEventBus, EventMap } from '../src/core/eventBus';
import * as repository from '../src/components/notifications/repository';
import {
  createNotificationHandlers,
  markAllRead,
  notify,
} from '../src/components/notifications/service';
import { subscribeNotificationHandlers } from '../src/components/notifications';

// In-memory notifications store with ON CONFLICT (dedup_key) semantics and
// failure injection — mirrors backend/src/components/notifications/repository.ts.
jest.mock('../src/components/notifications/repository', () => {
  type Row = Record<string, any>;
  const rows: Row[] = [];
  const batches: any[][] = [];
  let nextId = 1;
  let failNextInsert = false;
  return {
    __rows: rows,
    __batches: batches,
    __failNextInsert(value: boolean): void {
      failNextInsert = value;
    },
    __reset(): void {
      rows.length = 0;
      batches.length = 0;
      nextId = 1;
      failNextInsert = false;
    },
    insertBatch: async (inputs: any[]): Promise<void> => {
      batches.push(inputs);
      if (failNextInsert) {
        failNextInsert = false;
        throw new Error('simulated database failure');
      }
      for (const input of inputs) {
        // ON CONFLICT (dedup_key) DO NOTHING — duplicates are skipped.
        if (input.dedupKey && rows.some((r) => r.dedup_key === input.dedupKey)) {
          continue;
        }
        rows.push({
          id: nextId++,
          user_id: input.userId,
          type: input.type,
          message: input.message,
          application_id: input.applicationId ?? null,
          is_read: false,
          created_at: new Date(),
          dedup_key: input.dedupKey ?? null,
        });
      }
    },
    listByUser: async (userId: number) =>
      rows.filter((r) => r.user_id === userId).sort((a, b) => b.id - a.id),
    countUnread: async (userId: number) =>
      rows.filter((r) => r.user_id === userId && !r.is_read).length,
    markRead: async (id: number, userId: number) => {
      const row = rows.find((r) => r.id === id && r.user_id === userId);
      if (!row) return null;
      row.is_read = true;
      return row;
    },
    markAllRead: async (userId: number) => {
      let updated = 0;
      for (const row of rows) {
        if (row.user_id === userId && !row.is_read) {
          row.is_read = true;
          updated++;
        }
      }
      return updated;
    },
  };
});

const repo = repository as any;

/** Registrar fan-out port stub: registrars 99 and 100 exist. */
const deps = {
  getUserIdsByRole: jest.fn(async (role: 'registrar') =>
    role === 'registrar' ? [99, 100] : [],
  ),
};

const submittedPayload: EventMap['application.submitted'] = {
  applicationId: 10,
  userId: 1,
  submittedAt: '2026-12-19T10:00:00.000Z',
};

const resubmittedPayload: EventMap['application.resubmitted'] = {
  applicationId: 11,
  userId: 1,
  resubmittedAt: '2026-12-19T11:00:00.000Z',
};

const decidedPayload: EventMap['review.decided'] = {
  applicationId: 12,
  userId: 1,
  decision: 'approve',
  comment: 'documents verified',
  decidedBy: 2,
  decidedAt: '2026-12-19T12:00:00.000Z',
};

const confirmedPayload: EventMap['payment.confirmed'] = {
  applicationId: 13,
  userId: 1,
  paymentId: 7,
  amount: 5000,
  txId: 'MOCK-TX-7',
  confirmedAt: '2026-12-19T13:00:00.000Z',
};

beforeEach(() => {
  repo.__reset();
  deps.getUserIdsByRole.mockClear();
  deps.getUserIdsByRole.mockImplementation(async (role: 'registrar') =>
    role === 'registrar' ? [99, 100] : [],
  );
});

// ---------------------------------------------------------------------------
// Mapping — each §4.1 event produces the documented notification records
// ---------------------------------------------------------------------------

describe('event payload → notification mapping (ARCHITECTURE §4.1)', () => {
  test('application.submitted → student + every registrar, one atomic batch', async () => {
    const bus = createEventBus();
    const handlers = createNotificationHandlers(deps);
    bus.subscribe('application.submitted', handlers['application.submitted']);

    bus.publish('application.submitted', submittedPayload);
    await new Promise((r) => setImmediate(r)); // let the async handler settle

    expect(deps.getUserIdsByRole).toHaveBeenCalledWith('registrar');
    // ONE insertBatch call containing the COMPLETE fan-out (atomicity).
    expect(repo.__batches).toHaveLength(1);
    expect(repo.__batches[0]).toHaveLength(3);

    expect(repo.__rows).toHaveLength(3);
    const student = repo.__rows.find((r: any) => r.user_id === 1);
    expect(student).toMatchObject({
      type: 'application.submitted',
      message: 'Application submitted for review',
      application_id: 10,
      dedup_key: 'application.submitted:10:student',
      is_read: false,
    });

    for (const registrarId of [99, 100]) {
      const row = repo.__rows.find((r: any) => r.user_id === registrarId);
      expect(row).toMatchObject({
        type: 'application.submitted',
        message: 'New application awaiting review',
        application_id: 10,
        dedup_key: `application.submitted:10:registrar:${registrarId}`,
      });
    }
  });

  test('application.resubmitted → student + every registrar with resubmit wording', async () => {
    const bus = createEventBus();
    const handlers = createNotificationHandlers(deps);
    bus.subscribe('application.resubmitted', handlers['application.resubmitted']);

    bus.publish('application.resubmitted', resubmittedPayload);
    await new Promise((r) => setImmediate(r));

    expect(repo.__batches).toHaveLength(1); // still one atomic batch
    expect(repo.__rows).toHaveLength(3);
    expect(
      repo.__rows.find((r: any) => r.user_id === 1),
    ).toMatchObject({
      message: 'Application resubmitted',
      dedup_key: 'application.resubmitted:11:student',
    });
    expect(
      repo.__rows.find((r: any) => r.user_id === 99),
    ).toMatchObject({
      message: 'Adjusted application resubmitted',
      dedup_key: 'application.resubmitted:11:registrar:99',
    });
  });

  test('review.decided → student only, decision-specific message incl. comment', async () => {
    const bus = createEventBus();
    const handlers = createNotificationHandlers(deps);
    bus.subscribe('review.decided', handlers['review.decided']);

    bus.publish('review.decided', decidedPayload);
    await new Promise((r) => setImmediate(r));

    expect(repo.__rows).toHaveLength(1); // never the registrar
    expect(repo.__rows[0]).toMatchObject({
      user_id: 1,
      type: 'review.decided',
      message: 'Application approved: documents verified',
      application_id: 12,
      dedup_key: 'review.decided:12:approve:2026-12-19T12:00:00.000Z',
    });
    expect(deps.getUserIdsByRole).not.toHaveBeenCalled(); // no fan-out
  });

  test.each([
    ['reject', 'Application rejected: not eligible'],
    ['return', 'Application returned for adjustment: fix transcripts'],
  ] as const)(
    'review.decided %s → correct base message',
    async (decision, expected) => {
      const bus = createEventBus();
      const handlers = createNotificationHandlers(deps);
      bus.subscribe('review.decided', handlers['review.decided']);

      bus.publish('review.decided', {
        ...decidedPayload,
        decision,
        comment: decision === 'reject' ? 'not eligible' : 'fix transcripts',
        decidedAt: '2026-12-19T12:30:00.000Z',
      });
      await new Promise((r) => setImmediate(r));

      expect(repo.__rows[0].message).toBe(expected);
    },
  );

  test('review.decided with empty comment → message without a trailing colon', async () => {
    const bus = createEventBus();
    const handlers = createNotificationHandlers(deps);
    bus.subscribe('review.decided', handlers['review.decided']);

    bus.publish('review.decided', { ...decidedPayload, comment: '' });
    await new Promise((r) => setImmediate(r));

    expect(repo.__rows[0].message).toBe('Application approved');
  });

  test('payment.confirmed → student only, stable key payment.confirmed:<paymentId>', async () => {
    const bus = createEventBus();
    const handlers = createNotificationHandlers(deps);
    bus.subscribe('payment.confirmed', handlers['payment.confirmed']);

    bus.publish('payment.confirmed', confirmedPayload);
    await new Promise((r) => setImmediate(r));

    expect(repo.__rows).toHaveLength(1);
    expect(repo.__rows[0]).toMatchObject({
      user_id: 1,
      type: 'payment.confirmed',
      message: 'Payment confirmed — registration complete',
      application_id: 13,
      dedup_key: 'payment.confirmed:7',
    });
    expect(deps.getUserIdsByRole).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Idempotency — duplicate delivery must not create duplicate records
// ---------------------------------------------------------------------------

describe('duplicate event delivery (at-least-once outbox)', () => {
  test('payment.confirmed delivered twice → one row, both deliveries acked', async () => {
    const bus = createEventBus();
    const handlers = createNotificationHandlers(deps);
    bus.subscribe('payment.confirmed', handlers['payment.confirmed']);

    const first = await bus.publishAck('payment.confirmed', confirmedPayload);
    const second = await bus.publishAck('payment.confirmed', confirmedPayload);

    expect(first).toEqual({ subscribed: 1, acked: 1 });
    expect(second).toEqual({ subscribed: 1, acked: 1 }); // dedup is not an error
    expect(repo.__rows).toHaveLength(1);
    expect(repo.__rows[0].dedup_key).toBe('payment.confirmed:7');
  });

  test('duplicate application.submitted → one row per recipient', async () => {
    const bus = createEventBus();
    const handlers = createNotificationHandlers(deps);
    bus.subscribe('application.submitted', handlers['application.submitted']);

    bus.publish('application.submitted', submittedPayload);
    bus.publish('application.submitted', submittedPayload);
    await new Promise((r) => setImmediate(r));

    expect(repo.__rows).toHaveLength(3); // student + 2 registrars, not 6
  });
});

// ---------------------------------------------------------------------------
// Delivery guarantees (Task 8 refinement 3)
// ---------------------------------------------------------------------------

describe('delivery guarantees', () => {
  test('payment.confirmed: persistence failure → not acked (outbox will retry)', async () => {
    const bus = createEventBus();
    const handlers = createNotificationHandlers(deps);
    bus.subscribe('payment.confirmed', handlers['payment.confirmed']);
    repo.__failNextInsert(true);

    const result = await bus.publishAck('payment.confirmed', confirmedPayload);

    expect(result).toEqual({ subscribed: 1, acked: 0 });
    expect(repo.__rows).toHaveLength(0);
  });

  test('application.submitted: persistence failure → publish() does not throw (fire-and-forget)', async () => {
    const bus = createEventBus();
    const handlers = createNotificationHandlers(deps);
    bus.subscribe('application.submitted', handlers['application.submitted']);
    repo.__failNextInsert(true);
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    expect(() => bus.publish('application.submitted', submittedPayload)).not.toThrow();
    await new Promise((r) => setImmediate(r));

    // The originating business operation already succeeded; the failure is
    // only logged — and NO automatic retry exists for this event.
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('application.submitted'),
      expect.any(Error),
    );
    errorSpy.mockRestore();
  });

  test('application.submitted: registrar lookup failure → publish() does not throw', async () => {
    const bus = createEventBus();
    const handlers = createNotificationHandlers(deps);
    bus.subscribe('application.submitted', handlers['application.submitted']);
    deps.getUserIdsByRole.mockRejectedValueOnce(new Error('users table down'));
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    expect(() => bus.publish('application.submitted', submittedPayload)).not.toThrow();
    await new Promise((r) => setImmediate(r));

    expect(errorSpy).toHaveBeenCalled();
    expect(repo.__rows).toHaveLength(0); // atomic batch never ran
    errorSpy.mockRestore();
  });

  test('application.submitted: registrar lookup failure → publishAck reports unacked', async () => {
    const bus = createEventBus();
    const handlers = createNotificationHandlers(deps);
    bus.subscribe('application.submitted', handlers['application.submitted']);
    deps.getUserIdsByRole.mockRejectedValueOnce(new Error('users table down'));

    const result = await bus.publishAck('application.submitted', submittedPayload);

    expect(result).toEqual({ subscribed: 1, acked: 0 });
  });
});

// ---------------------------------------------------------------------------
// notify() port
// ---------------------------------------------------------------------------

describe('notify() port', () => {
  test('persists a single notification through insertBatch', async () => {
    await notify({
      userId: 5,
      type: 'application.submitted',
      message: 'manual note',
      applicationId: 3,
      dedupKey: 'application.submitted:3:student',
    });

    expect(repo.__batches).toHaveLength(1);
    expect(repo.__batches[0]).toHaveLength(1);
    expect(repo.__rows[0]).toMatchObject({
      user_id: 5,
      message: 'manual note',
      dedup_key: 'application.submitted:3:student',
    });
  });

  test('duplicate dedupKey via notify() → no second row, no error', async () => {
    const input = {
      userId: 5,
      type: 'payment.confirmed',
      message: 'Payment confirmed — registration complete',
      applicationId: 3,
      dedupKey: 'payment.confirmed:99',
    };
    await notify(input);
    await notify(input);

    expect(repo.__rows).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Bulk mark-all-as-read — caller-scoped, idempotent
// ---------------------------------------------------------------------------

describe('markAllRead() port', () => {
  test('marks only the caller rows and reports the updated count', async () => {
    await notify({
      userId: 5,
      type: 'application.submitted',
      message: 'a',
      applicationId: 1,
      dedupKey: 'mark-all:1',
    });
    await notify({
      userId: 5,
      type: 'review.decided',
      message: 'b',
      applicationId: 2,
      dedupKey: 'mark-all:2',
    });
    await notify({
      userId: 6,
      type: 'application.submitted',
      message: 'c',
      applicationId: 3,
      dedupKey: 'mark-all:3',
    });

    expect(await markAllRead(5)).toBe(2);

    // Caller-scoped: user 6's unread row survives.
    expect(
      repo.__rows.filter((r: { user_id: number; is_read: boolean }) => r.user_id === 5 && !r.is_read),
    ).toHaveLength(0);
    expect(
      repo.__rows.filter((r: { user_id: number; is_read: boolean }) => r.user_id === 6 && !r.is_read),
    ).toHaveLength(1);

    // Idempotent: nothing unread left for user 5.
    expect(await markAllRead(5)).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Wiring — subscribeNotificationHandlers (idempotent, port injected)
// ---------------------------------------------------------------------------

describe('subscribeNotificationHandlers wiring', () => {
  test('registers handlers once; repeated calls are no-ops (createApp safety)', async () => {
    const firstBus = createEventBus();
    const secondBus = createEventBus();
    const wiredDeps = {
      getUserIdsByRole: jest.fn(async () => [99]),
    };

    subscribeNotificationHandlers(firstBus, wiredDeps);
    subscribeNotificationHandlers(secondBus, wiredDeps); // ignored — already wired

    firstBus.publish('payment.confirmed', confirmedPayload);
    await new Promise((r) => setImmediate(r));
    secondBus.publish('payment.confirmed', confirmedPayload);
    await new Promise((r) => setImmediate(r));

    // Exactly ONE handler run: one insertBatch call (the second bus got none).
    expect(repo.__batches).toHaveLength(1);
    expect(repo.__rows).toHaveLength(1);
  });
});
