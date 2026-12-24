/**
 * Application Management Component — API/integration tests (Supertest).
 * Runs the real Express app (routes + service + middleware + error handling)
 * with an in-memory fake applications repository — no PostgreSQL required.
 *
 * Covered: auth required on every endpoint, student/registrar role gates,
 * create/list/get/edit/submit/resubmit/history flows, ownership isolation
 * (cross-student → 404), mass-assignment protection, status-history rows and
 * EventBus publishing.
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

// Stage 1 submission gate: readiness checks (profile/documents/program)
// need PostgreSQL. This suite tests the Applications state machine, so the
// gate router is replaced with an empty router — the Applications routes'
// own authenticate/requireRole still guard every endpoint, and readiness
// behaviour is covered by tests/submission-gate.test.ts instead.
jest.mock('../src/submissionGate', () => ({
  createSubmissionGateRouter: () => require('express').Router(),
}));

// In-memory applications + history store standing in for PostgreSQL.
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
import { changeStatus } from '../src/components/applications';

const app = createApp();
const repo = jest.requireMock('../src/components/applications/repository');

/** Tokens are crafted directly — authenticate() only verifies the JWT. */
function tokenFor(userId: number, role: 'student' | 'registrar'): string {
  return jwt.sign({ role }, process.env.JWT_SECRET!, {
    subject: String(userId),
    expiresIn: 3600,
  });
}

const student1 = tokenFor(1, 'student'); // owner of apps created with this token
const student2 = tokenFor(2, 'student');
const registrar = tokenFor(9, 'registrar');

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

type CapturedEvent = { name: string; payload: unknown };
let events: CapturedEvent[] = [];
let unsubscribers: Array<() => void> = [];

beforeEach(() => {
  repo.__reset();
  events = [];
  unsubscribers = [
    eventBus.subscribe('application.submitted', (payload) => {
      events.push({ name: 'application.submitted', payload });
    }),
    eventBus.subscribe('application.resubmitted', (payload) => {
      events.push({ name: 'application.resubmitted', payload });
    }),
  ];
});

afterEach(() => {
  unsubscribers.forEach((unsub) => unsub());
  unsubscribers = [];
});

async function createDraft(token: string, programName = 'BSc Computer Science') {
  const res = await request(app)
    .post('/api/applications')
    .set(bearer(token))
    .send({ program_name: programName });
  return res.body.application as { id: number; status: string };
}

// ---------------------------------------------------------------------------
// Authentication and role gates
// ---------------------------------------------------------------------------

describe('authentication and role gates', () => {
  const protectedCalls: Array<[string, string]> = [
    ['GET', '/api/applications'],
    ['GET', '/api/applications/1'],
    ['GET', '/api/applications/1/history'],
    ['POST', '/api/applications'],
    ['PATCH', '/api/applications/1'],
    ['POST', '/api/applications/1/submit'],
    ['POST', '/api/applications/1/resubmit'],
  ];

  test.each(protectedCalls)('%s %s requires authentication (401)', async (method, path) => {
    const res = await (request(app) as any)[method.toLowerCase()](path);
    expect(res.status).toBe(401);
  });

  test.each([
    ['POST', '/api/applications'],
    ['PATCH', '/api/applications/1'],
    ['POST', '/api/applications/1/submit'],
    ['POST', '/api/applications/1/resubmit'],
  ])('%s %s is student-only (registrar → 403)', async (method, path) => {
    const res = await (request(app) as any)[method.toLowerCase()](path)
      .set(bearer(registrar))
      .send({ program_name: 'Nope' });
    expect(res.status).toBe(403);
  });
});

// ---------------------------------------------------------------------------
// Create
// ---------------------------------------------------------------------------

describe('POST /api/applications', () => {
  test('creates a draft and records the create history entry (201)', async () => {
    const res = await request(app)
      .post('/api/applications')
      .set(bearer(student1))
      .send({ program_name: '  BSc Computer Science  ' });

    expect(res.status).toBe(201);
    expect(res.body.application).toMatchObject({
      id: 1,
      student_id: 1,
      status: 'draft',
      program_name: 'BSc Computer Science',
      submitted_at: null,
    });

    const history = repo.__history;
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      application_id: 1,
      from_status: null,
      to_status: 'draft',
      action: 'create',
      actor_id: 1,
    });
    expect(history[0].created_at).toBeDefined();
  });

  test('ignores protected fields in the body (no mass assignment)', async () => {
    const res = await request(app)
      .post('/api/applications')
      .set(bearer(student1))
      .send({
        program_name: 'MSc Software',
        student_id: 777,
        status: 'approved',
        id: 999,
        submitted_at: '2020-01-01T00:00:00Z',
      });

    expect(res.status).toBe(201);
    expect(res.body.application).toMatchObject({
      id: 1, // assigned by the repository, not the body
      student_id: 1, // from the token, not the body
      status: 'draft', // never from the body
      submitted_at: null,
    });
  });

  test('rejects a missing program_name with 400', async () => {
    const res = await request(app).post('/api/applications').set(bearer(student1)).send({});
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/program_name/);
  });

  test('rejects an empty program_name with 400', async () => {
    const res = await request(app)
      .post('/api/applications')
      .set(bearer(student1))
      .send({ program_name: '   ' });
    expect(res.status).toBe(400);
  });
});

// ---------------------------------------------------------------------------
// List / get
// ---------------------------------------------------------------------------

describe('GET /api/applications', () => {
  test('a student sees only their own applications', async () => {
    await createDraft(student1, 'App A of S1');
    await createDraft(student1, 'App B of S1');
    await createDraft(student2, 'App of S2');

    const res = await request(app).get('/api/applications').set(bearer(student1));

    expect(res.status).toBe(200);
    expect(res.body.applications).toHaveLength(2);
    expect(res.body.applications.every((a: any) => a.student_id === 1)).toBe(true);
    // newest first
    expect(res.body.applications[0].program_name).toBe('App B of S1');
  });

  test('a registrar sees every application', async () => {
    await createDraft(student1);
    await createDraft(student2);

    const res = await request(app).get('/api/applications').set(bearer(registrar));

    expect(res.status).toBe(200);
    expect(res.body.applications).toHaveLength(2);
  });
});

describe('GET /api/applications/:id', () => {
  test('the owner can read their application', async () => {
    const created = await createDraft(student1);
    const res = await request(app)
      .get(`/api/applications/${created.id}`)
      .set(bearer(student1));
    expect(res.status).toBe(200);
    expect(res.body.application).toMatchObject({ id: created.id, status: 'draft' });
  });

  test("another student gets 404 (existence not revealed)", async () => {
    const created = await createDraft(student1);
    const res = await request(app)
      .get(`/api/applications/${created.id}`)
      .set(bearer(student2));
    expect(res.status).toBe(404);
    expect(res.body.error).toMatch(/not found/i);
  });

  test('a registrar can read any application', async () => {
    const created = await createDraft(student1);
    const res = await request(app)
      .get(`/api/applications/${created.id}`)
      .set(bearer(registrar));
    expect(res.status).toBe(200);
  });

  test('a nonexistent id is 404', async () => {
    const res = await request(app).get('/api/applications/999').set(bearer(student1));
    expect(res.status).toBe(404);
  });

  test('a non-numeric id is 400', async () => {
    const res = await request(app).get('/api/applications/abc').set(bearer(student1));
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/invalid application id/i);
  });
});

// ---------------------------------------------------------------------------
// Edit
// ---------------------------------------------------------------------------

describe('PATCH /api/applications/:id', () => {
  test('edits a draft application (200)', async () => {
    const created = await createDraft(student1);
    const res = await request(app)
      .patch(`/api/applications/${created.id}`)
      .set(bearer(student1))
      .send({ program_name: 'BSc Computer Science (updated)' });

    expect(res.status).toBe(200);
    expect(res.body.application.program_name).toBe('BSc Computer Science (updated)');
    expect(res.body.application.status).toBe('draft');
  });

  test('edits an application returned for adjustment (200)', async () => {
    const created = await createDraft(student1);
    await request(app)
      .post(`/api/applications/${created.id}/submit`)
      .set(bearer(student1));
    await changeStatus(created.id, 'needs_adjustment', 'fix documents', 9);

    const res = await request(app)
      .patch(`/api/applications/${created.id}`)
      .set(bearer(student1))
      .send({ program_name: 'Corrected program' });

    expect(res.status).toBe(200);
    expect(res.body.application).toMatchObject({
      status: 'needs_adjustment',
      program_name: 'Corrected program',
    });
  });

  test('rejects an edit once submitted (409)', async () => {
    const created = await createDraft(student1);
    await request(app)
      .post(`/api/applications/${created.id}/submit`)
      .set(bearer(student1));

    const res = await request(app)
      .patch(`/api/applications/${created.id}`)
      .set(bearer(student1))
      .send({ program_name: 'Too late' });

    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/no longer be edited/);
  });

  test("cannot edit another student's application (404)", async () => {
    const created = await createDraft(student1);
    const res = await request(app)
      .patch(`/api/applications/${created.id}`)
      .set(bearer(student2))
      .send({ program_name: 'Hijacked' });
    expect(res.status).toBe(404);
    expect(repo.__apps[0].program_name).toBe('BSc Computer Science'); // unchanged
  });

  test('ignores status/student_id in the edit body', async () => {
    const created = await createDraft(student1);
    const res = await request(app)
      .patch(`/api/applications/${created.id}`)
      .set(bearer(student1))
      .send({ program_name: 'Still a draft', status: 'approved', student_id: 9 });

    expect(res.status).toBe(200);
    expect(res.body.application.status).toBe('draft');
    expect(res.body.application.student_id).toBe(1);
  });

  test('rejects a missing program_name with 400', async () => {
    const created = await createDraft(student1);
    const res = await request(app)
      .patch(`/api/applications/${created.id}`)
      .set(bearer(student1))
      .send({});
    expect(res.status).toBe(400);
  });
});

// ---------------------------------------------------------------------------
// Submit / resubmit
// ---------------------------------------------------------------------------

describe('POST /api/applications/:id/submit', () => {
  test('submits a draft and records history (200)', async () => {
    const created = await createDraft(student1);
    const res = await request(app)
      .post(`/api/applications/${created.id}/submit`)
      .set(bearer(student1));

    expect(res.status).toBe(200);
    expect(res.body.application.status).toBe('submitted');
    expect(res.body.application.submitted_at).not.toBeNull();

    expect(repo.__history).toHaveLength(2); // create + submit
    expect(repo.__history[1]).toMatchObject({
      from_status: 'draft',
      to_status: 'submitted',
      action: 'submit',
      actor_id: 1,
    });
  });

  test('publishes application.submitted after the commit', async () => {
    const created = await createDraft(student1);
    await request(app)
      .post(`/api/applications/${created.id}/submit`)
      .set(bearer(student1));

    expect(events).toHaveLength(1);
    expect(events[0].name).toBe('application.submitted');
    expect(events[0].payload).toMatchObject({ applicationId: created.id, userId: 1 });
    expect((events[0].payload as any).submittedAt).toEqual(expect.any(String));
  });

  test('submitting twice is 409 and publishes no second event', async () => {
    const created = await createDraft(student1);
    await request(app)
      .post(`/api/applications/${created.id}/submit`)
      .set(bearer(student1));
    const res = await request(app)
      .post(`/api/applications/${created.id}/submit`)
      .set(bearer(student1));

    expect(res.status).toBe(409);
    expect(events).toHaveLength(1);
  });

  test("cannot submit another student's application (404)", async () => {
    const created = await createDraft(student1);
    const res = await request(app)
      .post(`/api/applications/${created.id}/submit`)
      .set(bearer(student2));
    expect(res.status).toBe(404);
    expect(events).toHaveLength(0);
  });
});

describe('POST /api/applications/:id/resubmit', () => {
  async function returnedForAdjustment() {
    const created = await createDraft(student1);
    await request(app)
      .post(`/api/applications/${created.id}/submit`)
      .set(bearer(student1));
    await changeStatus(created.id, 'needs_adjustment', 'please revise', 9);
    return created;
  }

  test('resubmits a returned application (200) — status becomes submitted, not resubmitted', async () => {
    const created = await returnedForAdjustment();
    const res = await request(app)
      .post(`/api/applications/${created.id}/resubmit`)
      .set(bearer(student1));

    expect(res.status).toBe(200);
    expect(res.body.application.status).toBe('submitted'); // never 'resubmitted'

    const last = repo.__history[repo.__history.length - 1];
    expect(last).toMatchObject({
      from_status: 'needs_adjustment',
      to_status: 'submitted',
      action: 'resubmit',
      actor_id: 1,
      comment: null,
    });
  });

  test('publishes application.resubmitted', async () => {
    const created = await returnedForAdjustment();
    events = []; // drop the setup's application.submitted — assert this action only
    await request(app)
      .post(`/api/applications/${created.id}/resubmit`)
      .set(bearer(student1));

    expect(events.map((e) => e.name)).toEqual(['application.resubmitted']);
    expect(events[0].payload).toMatchObject({ applicationId: created.id, userId: 1 });
  });

  test('resubmitting a draft is 409', async () => {
    const created = await createDraft(student1);
    const res = await request(app)
      .post(`/api/applications/${created.id}/resubmit`)
      .set(bearer(student1));
    expect(res.status).toBe(409);
    expect(events).toHaveLength(0);
  });

  test("cannot resubmit another student's application (404)", async () => {
    const created = await returnedForAdjustment();
    const res = await request(app)
      .post(`/api/applications/${created.id}/resubmit`)
      .set(bearer(student2));
    expect(res.status).toBe(404);
  });
});

// ---------------------------------------------------------------------------
// Status history
// ---------------------------------------------------------------------------

describe('GET /api/applications/:id/history', () => {
  test('returns the full history oldest-first with actor and timestamps', async () => {
    const created = await createDraft(student1);
    await request(app)
      .post(`/api/applications/${created.id}/submit`)
      .set(bearer(student1));

    const res = await request(app)
      .get(`/api/applications/${created.id}/history`)
      .set(bearer(student1));

    expect(res.status).toBe(200);
    expect(res.body.history).toHaveLength(2);
    expect(res.body.history[0]).toMatchObject({
      from_status: null,
      to_status: 'draft',
      action: 'create',
      actor_id: 1,
    });
    expect(res.body.history[1]).toMatchObject({
      from_status: 'draft',
      to_status: 'submitted',
      action: 'submit',
      actor_id: 1,
    });
    expect(res.body.history[0].created_at).toBeDefined();
    expect(res.body.history[1].created_at).toBeDefined();
  });

  test("404s for another student's history", async () => {
    const created = await createDraft(student1);
    const res = await request(app)
      .get(`/api/applications/${created.id}/history`)
      .set(bearer(student2));
    expect(res.status).toBe(404);
  });

  test('a registrar can read any history', async () => {
    const created = await createDraft(student1);
    const res = await request(app)
      .get(`/api/applications/${created.id}/history`)
      .set(bearer(registrar));
    expect(res.status).toBe(200);
    expect(res.body.history).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// End-to-end student flow through the API
// ---------------------------------------------------------------------------

describe('student lifecycle (create → edit → submit → return → resubmit)', () => {
  test('walks the full Task-3 path with correct history at each step', async () => {
    // 1. create draft
    const created = await createDraft(student1, 'BSc Nursing');

    // 2. edit while draft
    const edited = await request(app)
      .patch(`/api/applications/${created.id}`)
      .set(bearer(student1))
      .send({ program_name: 'BSc Nursing (revised)' });
    expect(edited.body.application.program_name).toBe('BSc Nursing (revised)');

    // 3. submit
    const submitted = await request(app)
      .post(`/api/applications/${created.id}/submit`)
      .set(bearer(student1));
    expect(submitted.body.application.status).toBe('submitted');

    // 4. registrar returns it for adjustment (via the changeStatus port)
    await changeStatus(created.id, 'needs_adjustment', 'upload clearer ID', 9);

    // 5. student edits the returned application
    const reedited = await request(app)
      .patch(`/api/applications/${created.id}`)
      .set(bearer(student1))
      .send({ program_name: 'BSc Nursing (final)' });
    expect(reedited.body.application.status).toBe('needs_adjustment');

    // 6. resubmit → current status is submitted again
    const resubmitted = await request(app)
      .post(`/api/applications/${created.id}/resubmit`)
      .set(bearer(student1));
    expect(resubmitted.body.application.status).toBe('submitted');

    // history: create, submit, return, resubmit — oldest first
    const historyRes = await request(app)
      .get(`/api/applications/${created.id}/history`)
      .set(bearer(student1));
    expect(historyRes.body.history.map((h: any) => h.action)).toEqual([
      'create',
      'submit',
      'return',
      'resubmit',
    ]);

    // events: one submitted + one resubmitted
    expect(events.map((e) => e.name)).toEqual([
      'application.submitted',
      'application.resubmitted',
    ]);
  });
});
