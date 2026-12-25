/**
 * Notification Component — API/integration tests (Supertest).
 *
 * Runs the REAL Express app: real routes, real service, real EventBus and the
 * REAL subscription wiring inside createApp() — with an in-memory
 * notifications repository and a stubbed registrar fan-out port (no
 * PostgreSQL required).
 *
 * Covered: authentication on every endpoint, recipient/ownership isolation
 * (each user sees only their own rows), unread/read behavior, mark-as-read
 * ownership protection (404 for foreign ids) and idempotency, bulk
 * mark-all-as-read (caller-scoped, idempotent) — the same
 * payment.confirmed event delivered twice creates ONE notification.
 */
import request from 'supertest';
import jwt from 'jsonwebtoken';

// In-memory notifications store with ON CONFLICT (dedup_key) semantics —
// mirrors backend/src/components/notifications/repository.ts.
jest.mock('../src/components/notifications/repository', () => {
  type Row = Record<string, any>;
  const rows: Row[] = [];
  let nextId = 1;
  return {
    __rows: rows,
    __reset(): void {
      rows.length = 0;
      nextId = 1;
    },
    insertBatch: async (inputs: any[]): Promise<void> => {
      for (const input of inputs) {
        if (input.dedupKey && rows.some((r) => r.dedup_key === input.dedupKey)) {
          continue; // ON CONFLICT (dedup_key) DO NOTHING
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
      rows
        .filter((r) => r.user_id === userId)
        .sort((a, b) => b.id - a.id), // newest first (created_at ties → id)
    countUnread: async (userId: number) =>
      rows.filter((r) => r.user_id === userId && !r.is_read).length,
    markRead: async (id: number, userId: number) => {
      const row = rows.find((r) => r.id === id && r.user_id === userId);
      if (!row) return null; // foreign id → no row → 404 at the edge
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

// Registrar fan-out port (injected through app.ts): one registrar exists, id 3.
jest.mock('../src/components/auth/repository', () => ({
  findIdsByRole: jest.fn(async (role: string) => (role === 'registrar' ? [3] : [])),
  findByEmail: jest.fn(async () => null),
  findById: jest.fn(async () => null),
  create: jest.fn(async () => {
    throw new Error('not used in this suite');
  }),
}));

import { createApp } from '../src/app';
import { eventBus, EventMap } from '../src/core/eventBus';

const app = createApp();

/** Tokens are crafted directly — authenticate() only verifies the JWT. */
function tokenFor(userId: number, role: 'student' | 'registrar'): string {
  return jwt.sign({ role }, process.env.JWT_SECRET!, {
    subject: String(userId),
    expiresIn: 3600,
  });
}

const studentA = tokenFor(1, 'student'); // owns notifications
const studentB = tokenFor(2, 'student'); // owns nothing
const registrar = tokenFor(3, 'registrar'); // received the fan-out

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

const submittedPayload: EventMap['application.submitted'] = {
  applicationId: 10,
  userId: 1,
  submittedAt: '2026-12-19T10:00:00.000Z',
};
const decidedPayload: EventMap['review.decided'] = {
  applicationId: 10,
  userId: 1,
  decision: 'approve',
  comment: 'ok',
  decidedBy: 3,
  decidedAt: '2026-12-19T12:00:00.000Z',
};
const confirmedPayload: EventMap['payment.confirmed'] = {
  applicationId: 10,
  userId: 1,
  paymentId: 500,
  amount: 5000,
  txId: 'MOCK-TX-500',
  confirmedAt: '2026-12-19T13:00:00.000Z',
};

beforeAll(async () => {
  // Seed through the REAL createApp() wiring (handlers subscribed on the
  // singleton bus) — this is the event-to-notification integration check.
  // Each publish is awaited separately so rows land in publish order
  // (the submitted handler has an extra async registrar-lookup hop).
  const settle = () => new Promise((r) => setImmediate(r));
  eventBus.publish('application.submitted', submittedPayload);
  await settle();
  eventBus.publish('review.decided', decidedPayload);
  await settle();
  eventBus.publish('payment.confirmed', confirmedPayload);
  eventBus.publish('payment.confirmed', confirmedPayload); // duplicate delivery
  await settle();
});

// No per-test reset: the seeded rows are shared state and the read/mark-read
// tests below are intentionally ordered (each documents what it changes).

// ---------------------------------------------------------------------------
// Authentication
// ---------------------------------------------------------------------------

describe('authentication', () => {
  test('GET /api/notifications without a token → 401', async () => {
    await request(app).get('/api/notifications').expect(401);
  });

  test('GET /api/notifications/unread-count without a token → 401', async () => {
    await request(app).get('/api/notifications/unread-count').expect(401);
  });

  test('POST /api/notifications/:id/read without a token → 401', async () => {
    await request(app).post('/api/notifications/1/read').expect(401);
  });

  test('garbage token → 401', async () => {
    await request(app)
      .get('/api/notifications')
      .set(bearer('not-a-jwt'))
      .expect(401);
  });
});

// ---------------------------------------------------------------------------
// Event → notification through the wired app (seeded in beforeAll)
// ---------------------------------------------------------------------------

describe('event-to-notification integration (createApp wiring)', () => {
  test('student sees exactly their own notifications, newest first', async () => {
    const res = await request(app)
      .get('/api/notifications')
      .set(bearer(studentA))
      .expect(200);

    expect(res.body.notifications).toHaveLength(3); // submitted + decided + confirmed
    const types = res.body.notifications.map((n: any) => n.type);
    expect(types).toEqual([
      'payment.confirmed', // published last → highest id → first
      'review.decided',
      'application.submitted',
    ]);

    const [payment, decided, submitted] = res.body.notifications;
    expect(submitted).toMatchObject({
      userId: 1,
      message: 'Application submitted for review',
      applicationId: 10,
      isRead: false,
    });
    expect(decided).toMatchObject({
      message: 'Application approved: ok',
      isRead: false,
    });
    expect(payment).toMatchObject({
      message: 'Payment confirmed — registration complete',
      applicationId: 10,
    });
    // Internal dedup key must never leak through the API.
    expect(payment.dedupKey).toBeUndefined();
    expect(payment.dedup_key).toBeUndefined();
    expect(payment.createdAt).toEqual(expect.any(String));
  });

  test('duplicate payment.confirmed delivery created ONE row', async () => {
    const res = await request(app)
      .get('/api/notifications')
      .set(bearer(studentA))
      .expect(200);

    const payments = res.body.notifications.filter(
      (n: any) => n.type === 'payment.confirmed',
    );
    expect(payments).toHaveLength(1);
  });

  test('another student sees none of them (ownership isolation)', async () => {
    const res = await request(app)
      .get('/api/notifications')
      .set(bearer(studentB))
      .expect(200);
    expect(res.body.notifications).toEqual([]);

    const count = await request(app)
      .get('/api/notifications/unread-count')
      .set(bearer(studentB))
      .expect(200);
    expect(count.body.count).toBe(0);
  });

  test('registrar received the application.submitted fan-out', async () => {
    const res = await request(app)
      .get('/api/notifications')
      .set(bearer(registrar))
      .expect(200);

    expect(res.body.notifications).toHaveLength(1);
    expect(res.body.notifications[0]).toMatchObject({
      userId: 3,
      type: 'application.submitted',
      message: 'New application awaiting review',
      applicationId: 10,
      isRead: false,
    });
  });
});

// ---------------------------------------------------------------------------
// Unread / read behavior
// ---------------------------------------------------------------------------

describe('unread count and mark-as-read', () => {
  test('unread-count is caller-scoped and drops after mark-read', async () => {
    const before = await request(app)
      .get('/api/notifications/unread-count')
      .set(bearer(studentA))
      .expect(200);
    expect(before.body.count).toBe(3);

    const list = await request(app)
      .get('/api/notifications')
      .set(bearer(studentA))
      .expect(200);
    const target = list.body.notifications[0];

    const read = await request(app)
      .post(`/api/notifications/${target.id}/read`)
      .set(bearer(studentA))
      .expect(200);
    expect(read.body.notification).toMatchObject({
      id: target.id,
      isRead: true,
      userId: 1,
    });

    const after = await request(app)
      .get('/api/notifications/unread-count')
      .set(bearer(studentA))
      .expect(200);
    expect(after.body.count).toBe(2);

    // The registrar's count is unaffected (caller-scoped).
    const registrarCount = await request(app)
      .get('/api/notifications/unread-count')
      .set(bearer(registrar))
      .expect(200);
    expect(registrarCount.body.count).toBe(1);
  });

  test('marking the same notification read twice is idempotent', async () => {
    const list = await request(app)
      .get('/api/notifications')
      .set(bearer(studentA))
      .expect(200);
    const target = list.body.notifications[0];

    const first = await request(app)
      .post(`/api/notifications/${target.id}/read`)
      .set(bearer(studentA))
      .expect(200);
    expect(first.body.notification.isRead).toBe(true);

    const second = await request(app)
      .post(`/api/notifications/${target.id}/read`)
      .set(bearer(studentA))
      .expect(200);
    expect(second.body.notification.isRead).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Ownership protection on mark-as-read
// ---------------------------------------------------------------------------

describe('mark-as-read authorization', () => {
  test("marking another user's notification → 404 (existence never revealed)", async () => {
    const registrarList = await request(app)
      .get('/api/notifications')
      .set(bearer(registrar))
      .expect(200);
    const foreignId = registrarList.body.notifications[0].id;

    await request(app)
      .post(`/api/notifications/${foreignId}/read`)
      .set(bearer(studentA))
      .expect(404);

    // The registrar's row is untouched.
    const stillUnread = await request(app)
      .get('/api/notifications/unread-count')
      .set(bearer(registrar))
      .expect(200);
    expect(stillUnread.body.count).toBe(1);
  });

  test('non-existent id → 404', async () => {
    await request(app)
      .post('/api/notifications/999999/read')
      .set(bearer(studentA))
      .expect(404);
  });

  test('invalid id (0) → 400', async () => {
    await request(app)
      .post('/api/notifications/0/read')
      .set(bearer(studentA))
      .expect(400);
  });
});

// ---------------------------------------------------------------------------
// Bulk mark-all-as-read (POST /api/notifications/read-all)
// ---------------------------------------------------------------------------

describe('mark-all-as-read', () => {
  // Ordered within the describe: shared seeded state (no per-test reset).
  // Entry state: studentA 2 unread, registrar 1 unread, studentB none.

  test("marks only the caller's unread rows (registrar's row untouched)", async () => {
    const before = await request(app)
      .get('/api/notifications/unread-count')
      .set(bearer(studentA))
      .expect(200);
    expect(before.body.count).toBe(2);

    const first = await request(app)
      .post('/api/notifications/read-all')
      .set(bearer(studentA))
      .expect(200);
    expect(first.body).toEqual({ updated: 2 });

    // Caller-scoped UPDATE: the registrar's unread row is unaffected.
    const registrarCount = await request(app)
      .get('/api/notifications/unread-count')
      .set(bearer(registrar))
      .expect(200);
    expect(registrarCount.body.count).toBe(1);

    const after = await request(app)
      .get('/api/notifications/unread-count')
      .set(bearer(studentA))
      .expect(200);
    expect(after.body.count).toBe(0);

    const list = await request(app)
      .get('/api/notifications')
      .set(bearer(studentA))
      .expect(200);
    expect(list.body.notifications.every((n: { isRead: boolean }) => n.isRead)).toBe(
      true,
    );
  });

  test('repeating read-all is idempotent → updated: 0', async () => {
    const second = await request(app)
      .post('/api/notifications/read-all')
      .set(bearer(studentA))
      .expect(200);
    expect(second.body).toEqual({ updated: 0 });
  });

  test('registrar bulk-marks their own rows; caller with none → 0', async () => {
    const registrarRead = await request(app)
      .post('/api/notifications/read-all')
      .set(bearer(registrar))
      .expect(200);
    expect(registrarRead.body).toEqual({ updated: 1 });

    const registrarCount = await request(app)
      .get('/api/notifications/unread-count')
      .set(bearer(registrar))
      .expect(200);
    expect(registrarCount.body.count).toBe(0);

    const empty = await request(app)
      .post('/api/notifications/read-all')
      .set(bearer(studentB))
      .expect(200);
    expect(empty.body).toEqual({ updated: 0 });
  });

  test('without a token → 401', async () => {
    await request(app).post('/api/notifications/read-all').expect(401);
  });
});
