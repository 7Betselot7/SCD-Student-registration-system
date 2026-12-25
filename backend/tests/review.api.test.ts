/**
 * Review Workflow Component — API/integration tests (Supertest).
 *
 * Runs the real Express app (routes + service + middleware + error handling)
 * with an in-memory applications repository — the REAL Application
 * Management state machine (transition table, history writes) and the REAL
 * EventBus are exercised; no PostgreSQL required.
 *
 * Covered: all three decisions, comment/history recording, JWT actor,
 * role gates (403/401), validation (400), status precondition (409),
 * missing application (404) and `review.decided` publish rules.
 */
import request from 'supertest';
import jwt from 'jsonwebtoken';

// Task 8 opt-out: Notification subscribes inside createApp(). This suite
// publishes real events and must stay PostgreSQL-free, so the notification
// wiring is disabled here (events still reach this test's own subscribers).
jest.mock('../src/components/notifications', () => ({
  notificationsRouter: require('express').Router(),
  subscribeNotificationHandlers: jest.fn(() => () => {}),
}));

// In-memory applications + history store standing in for PostgreSQL
// (same factory pattern as applications.api.test.ts).
jest.mock('../src/components/applications/repository', () => {
  type AnyRow = Record<string, any>;
  const apps: AnyRow[] = [];
  const history: AnyRow[] = [];
  let nextAppId = 1;
  let nextHistoryId = 1;

  return {
    __apps: apps,
    __history: history,
    __reset(): void {
      apps.length = 0;
      history.length = 0;
      nextAppId = 1;
      nextHistoryId = 1;
    },
    create: async ({ studentId, programName }: { studentId: number; programName: string }) => {
      const now = new Date();
      const app = {
        id: nextAppId++,
        student_id: studentId,
        status: 'draft',
        program_name: programName,
        submitted_at: null,
        created_at: now,
        updated_at: now,
      };
      apps.push(app);
      history.push({
        id: nextHistoryId++,
        application_id: app.id,
        from_status: null,
        to_status: 'draft',
        action: 'create',
        actor_id: studentId,
        comment: null,
        created_at: new Date(),
      });
      return { ...app };
    },
    findById: async (id: number) => apps.find((a) => a.id === id) ?? null,
    listByStudent: async (studentId: number) =>
      apps.filter((a) => a.student_id === studentId).sort((a, b) => b.id - a.id),
    listAll: async () => [...apps].sort((a, b) => b.id - a.id),
    updateProgramName: async (id: number, expectedStatus: string, programName: string) => {
      const app = apps.find((a) => a.id === id);
      if (!app || app.status !== expectedStatus) return null;
      app.program_name = programName;
      app.updated_at = new Date();
      return { ...app };
    },
    applyTransition: async (input: {
      id: number;
      fromStatus: string;
      toStatus: string;
      action: string;
      actorId: number | null;
      reason?: string;
      setsSubmittedAt: boolean;
    }) => {
      const app = apps.find((a) => a.id === input.id);
      if (!app || app.status !== input.fromStatus) return null;
      app.status = input.toStatus;
      app.updated_at = new Date();
      if (input.setsSubmittedAt) app.submitted_at = new Date();
      history.push({
        id: nextHistoryId++,
        application_id: app.id,
        from_status: input.fromStatus,
        to_status: input.toStatus,
        action: input.action,
        actor_id: input.actorId,
        comment: input.reason ?? null,
        created_at: new Date(),
      });
      return { ...app };
    },
    listHistory: async (applicationId: number) =>
      history
        .filter((h) => h.application_id === applicationId)
        .sort((a, b) => a.id - b.id)
        .map((h) => ({ ...h })),
    getReportRows: async () => [...apps],
  };
});

import { createApp } from '../src/app';
import { eventBus } from '../src/core/eventBus';

const app = createApp();
const repo = jest.requireMock('../src/components/applications/repository');

/** Tokens are crafted directly — authenticate() only verifies the JWT. */
function tokenFor(userId: number, role: 'student' | 'registrar'): string {
  return jwt.sign({ role }, process.env.JWT_SECRET!, {
    subject: String(userId),
    expiresIn: 3600,
  });
}

const student = tokenFor(1, 'student');
const registrar = tokenFor(9, 'registrar');
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

function seedApplication(status: string, studentId = 1): number {
  const id = repo.__apps.length + 1;
  repo.__apps.push({
    id,
    student_id: studentId,
    status,
    program_name: 'BSc Computer Science',
    submitted_at: status === 'submitted' ? new Date() : null,
    created_at: new Date(),
    updated_at: new Date(),
  });
  return id;
}

function review(
  token: string,
  id: number | string,
  body: Record<string, unknown>,
) {
  return request(app)
    .post(`/api/applications/${id}/review`)
    .set(bearer(token))
    .send(body);
}

type DecidedPayload = {
  applicationId: number;
  userId: number;
  decision: string;
  comment: string;
  decidedBy: number;
  decidedAt: string;
};

let events: DecidedPayload[] = [];
let unsubscribe: () => void = () => undefined;

beforeEach(() => {
  repo.__reset();
  seedApplication('submitted'); // application 1 → student 1
  events = [];
  unsubscribe = eventBus.subscribe('review.decided', (payload) => {
    events.push(payload);
  });
});

afterEach(() => unsubscribe());

// ---------------------------------------------------------------------------
// Successful decisions + history recording
// ---------------------------------------------------------------------------
describe('registrar decisions', () => {
  test('approve → 200, status approved, history records action/actor/comment', async () => {
    const id = seedApplication('submitted'); // app 2

    const res = await review(registrar, id, {
      decision: 'approve',
      comment: 'Documents look complete',
    });

    expect(res.status).toBe(200);
    expect(res.body.application).toMatchObject({
      id,
      status: 'approved',
      student_id: 1,
    });

    const rows = repo.__history.filter((h: any) => h.application_id === id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      from_status: 'submitted',
      to_status: 'approved',
      action: 'approve',
      actor_id: 9,
      comment: 'Documents look complete',
    });
  });

  test('reject → 200, status rejected, history records the comment', async () => {
    const id = seedApplication('submitted');

    const res = await review(registrar, id, {
      decision: 'reject',
      comment: 'Transcript is illegible',
    });

    expect(res.status).toBe(200);
    expect(res.body.application.status).toBe('rejected');
    const rows = repo.__history.filter((h: any) => h.application_id === id);
    expect(rows[0]).toMatchObject({
      to_status: 'rejected',
      action: 'reject',
      actor_id: 9,
      comment: 'Transcript is illegible',
    });
  });

  test('return → 200, status needs_adjustment, comment recorded', async () => {
    const id = seedApplication('submitted');

    const res = await review(registrar, id, {
      decision: 'return',
      comment: 'Please fix the study program choice',
    });

    expect(res.status).toBe(200);
    expect(res.body.application.status).toBe('needs_adjustment');
    const rows = repo.__history.filter((h: any) => h.application_id === id);
    expect(rows[0]).toMatchObject({
      to_status: 'needs_adjustment',
      action: 'return',
      actor_id: 9,
      comment: 'Please fix the study program choice',
    });
  });

  test('approve without a comment → 200 and a null history comment', async () => {
    const id = seedApplication('submitted');

    const res = await review(registrar, id, { decision: 'approve' });

    expect(res.status).toBe(200);
    const rows = repo.__history.filter((h: any) => h.application_id === id);
    expect(rows[0].comment).toBeNull();
  });

  test('actor and status come from the JWT/state machine, never the body', async () => {
    const id = seedApplication('submitted');

    const res = await review(registrar, id, {
      decision: 'approve',
      comment: 'ok',
      decidedBy: 999, // forged
      student_id: 777, // forged
      status: 'registered', // forged
      id: 4242, // forged
    });

    expect(res.status).toBe(200);
    expect(res.body.application.id).toBe(id); // body id ignored
    expect(res.body.application.student_id).toBe(1); // body student ignored
    expect(res.body.application.status).toBe('approved'); // transition decided by state machine
    const rows = repo.__history.filter((h: any) => h.application_id === id);
    expect(rows[0].actor_id).toBe(9); // registrar from the token
  });
});

// ---------------------------------------------------------------------------
// Role gates
// ---------------------------------------------------------------------------
describe('authorization', () => {
  test.each(['approve', 'reject', 'return'] as const)(
    'student %s attempt → 403',
    async (decision) => {
      const res = await review(student, 1, {
        decision,
        comment: 'let me in',
      });
      expect(res.status).toBe(403);
      expect(repo.__history).toHaveLength(0);
      expect(events).toHaveLength(0);
    },
  );

  test('unauthenticated request → 401', async () => {
    const res = await request(app)
      .post('/api/applications/1/review')
      .send({ decision: 'approve' });
    expect(res.status).toBe(401);
    expect(events).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Input validation (400)
// ---------------------------------------------------------------------------
describe('validation', () => {
  test.each(['delete', 'APPROVE', '', 'yes'])(
    'invalid decision %j → 400',
    async (decision) => {
      const res = await review(registrar, 1, { decision, comment: 'x' });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/invalid decision/i);
      expect(repo.__history).toHaveLength(0);
      expect(events).toHaveLength(0);
    },
  );

  test('missing body → 400', async () => {
    const res = await request(app)
      .post('/api/applications/1/review')
      .set(bearer(registrar))
      .send({});
    expect(res.status).toBe(400);
  });

  test('return without a comment → 400', async () => {
    const res = await review(registrar, 1, { decision: 'return' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/non-empty comment/i);
    expect(repo.__history).toHaveLength(0);
    expect(events).toHaveLength(0);
  });

  test('return with a whitespace-only comment → 400', async () => {
    const res = await review(registrar, 1, { decision: 'return', comment: '   ' });
    expect(res.status).toBe(400);
    expect(repo.__history).toHaveLength(0);
  });

  test('non-string comment → 400', async () => {
    const res = await review(registrar, 1, { decision: 'approve', comment: 42 });
    expect(res.status).toBe(400);
    expect(events).toHaveLength(0);
  });

  test('invalid application id → 400', async () => {
    const res = await review(registrar, 'abc', { decision: 'approve' });
    expect(res.status).toBe(400);
  });
});

// ---------------------------------------------------------------------------
// Status precondition (409) and missing application (404)
// ---------------------------------------------------------------------------
describe('preconditions', () => {
  test.each(['draft', 'approved', 'rejected', 'needs_adjustment', 'registered'])(
    'application in status %s → 409',
    async (status) => {
      const id = seedApplication(status);
      const res = await review(registrar, id, { decision: 'approve', comment: 'x' });
      expect(res.status).toBe(409);
      expect(res.body.error).toMatch(/only submitted/i);
      expect(repo.__history.filter((h: any) => h.application_id === id)).toHaveLength(0);
      expect(events).toHaveLength(0);
    },
  );

  test('nonexistent application → 404', async () => {
    const res = await review(registrar, 999, { decision: 'approve' });
    expect(res.status).toBe(404);
    expect(events).toHaveLength(0);
  });

  test('second decision on the same application → 409 and no second event', async () => {
    const first = await review(registrar, 1, { decision: 'approve', comment: 'ok' });
    expect(first.status).toBe(200);
    expect(events).toHaveLength(1);

    const second = await review(registrar, 1, { decision: 'reject', comment: 'again' });
    expect(second.status).toBe(409); // now approved — no longer submitted
    expect(events).toHaveLength(1); // failed transition published nothing
    expect(repo.__history.filter((h: any) => h.application_id === 1)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// review.decided event contract (ARCHITECTURE §4.1)
// ---------------------------------------------------------------------------
describe('review.decided event', () => {
  test('published with the exact payload after a successful transition', async () => {
    const id = seedApplication('submitted');

    const res = await review(registrar, id, {
      decision: 'return',
      comment: 'Fix page 2',
    });
    expect(res.status).toBe(200);

    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({
      applicationId: id,
      userId: 1, // the student owner, not the registrar
      decision: 'return',
      comment: 'Fix page 2',
      decidedBy: 9,
      decidedAt: expect.any(String),
    });
    // decidedAt must be a valid ISO timestamp.
    expect(new Date(events[0].decidedAt).toISOString()).toBe(events[0].decidedAt);
  });

  test('not published when validation fails (400)', async () => {
    await review(registrar, 1, { decision: 'return' }); // missing comment
    expect(events).toHaveLength(0);
  });

  test('not published when authorization fails (403)', async () => {
    await review(student, 1, { decision: 'approve', comment: 'x' });
    expect(events).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Comment normalization and length limit
// ---------------------------------------------------------------------------
describe('comment normalization and limits', () => {
  test('approve stores the TRIMMED comment in status history', async () => {
    const res = await review(registrar, 1, {
      decision: 'approve',
      comment: '   Looks good   ',
    });

    expect(res.status).toBe(200);
    const rows = repo.__history.filter((h: any) => h.application_id === 1);
    expect(rows[0].comment).toBe('Looks good');
    expect(events[0].comment).toBe('Looks good');
  });

  test('return stores the trimmed non-empty comment', async () => {
    const id = seedApplication('submitted');

    const res = await review(registrar, id, {
      decision: 'return',
      comment: '  Fix the date  ',
    });

    expect(res.status).toBe(200);
    const rows = repo.__history.filter((h: any) => h.application_id === id);
    expect(rows[0].comment).toBe('Fix the date');
  });

  test('whitespace-only comment on approve → NULL history comment, "" event comment', async () => {
    const res = await review(registrar, 1, {
      decision: 'approve',
      comment: '    ',
    });

    expect(res.status).toBe(200);
    const rows = repo.__history.filter((h: any) => h.application_id === 1);
    expect(rows[0].comment).toBeNull(); // normalized to NULL in history
    expect(events).toHaveLength(1);
    expect(events[0].comment).toBe(''); // EventMap contract: still a string
  });

  test('omitted comment on reject → NULL history comment', async () => {
    const id = seedApplication('submitted');

    const res = await review(registrar, id, { decision: 'reject' });

    expect(res.status).toBe(200);
    const rows = repo.__history.filter((h: any) => h.application_id === id);
    expect(rows[0].comment).toBeNull();
    expect(events[0].comment).toBe('');
  });

  test('comment of exactly 2000 characters is accepted', async () => {
    const res = await review(registrar, 1, {
      decision: 'approve',
      comment: 'a'.repeat(2000),
    });

    expect(res.status).toBe(200);
    const rows = repo.__history.filter((h: any) => h.application_id === 1);
    expect(rows[0].comment).toHaveLength(2000);
  });

  test.each(['approve', 'return'] as const)(
    '%s comment of 2001 characters → 400',
    async (decision) => {
      const id = seedApplication('submitted');
      const res = await review(registrar, id, {
        decision,
        comment: 'a'.repeat(2001),
      });

      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/at most 2000 characters/i);
      expect(repo.__history.filter((h: any) => h.application_id === id)).toHaveLength(0);
      expect(events).toHaveLength(0);
    },
  );
});

// ---------------------------------------------------------------------------
// Concurrent conflicting decisions (existing optimistic lock)
// ---------------------------------------------------------------------------
describe('concurrent decisions', () => {
  test('simultaneous conflicting decisions: only one succeeds, one history row, one event', async () => {
    // Two registrars race the same submitted application (app 1).
    // Application Management's optimistic lock
    // (UPDATE ... WHERE id AND status = fromStatus → null → 409) guarantees
    // that the second write cannot overwrite the first.
    const [first, second] = await Promise.all([
      review(registrar, 1, { decision: 'approve', comment: 'ok' }),
      review(registrar, 1, { decision: 'reject', comment: 'no' }),
    ]);

    // Exactly one winner, exactly one 409 (precondition or optimistic lock).
    expect([first.status, second.status].sort()).toEqual([200, 409]);

    // Exactly one status-history transition was recorded.
    const rows = repo.__history.filter((h: any) => h.application_id === 1);
    expect(rows).toHaveLength(1);

    // Exactly one review.decided event, matching the winning decision.
    expect(events).toHaveLength(1);
    const winnerDecision = first.status === 200 ? 'approve' : 'reject';
    const winnerStatus = winnerDecision === 'approve' ? 'approved' : 'rejected';
    expect(events[0].decision).toBe(winnerDecision);
    expect(events[0].applicationId).toBe(1);
    expect(rows[0].to_status).toBe(winnerStatus);
    expect(rows[0].action).toBe(winnerDecision);
    expect(rows[0].actor_id).toBe(9);
  });
});
