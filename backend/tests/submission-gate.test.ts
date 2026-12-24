/**
 * Submission readiness gate (Stage 1) — behaviour tests.
 *
 * Runs the REAL gate router (auth + role + readiness checks + error
 * forwarding) in front of a stand-in "service reached" route, with the
 * three component ports mocked. No PostgreSQL and no full application —
 * the state machine itself is covered by applications.api.test.ts, and
 * real end-to-end gating lives in integration/onboarding.test.ts.
 *
 * Covered: pass-through when ready, 409 + `missing` aggregation (profile,
 * documents, catalogue program), ownership 404 before any readiness leak,
 * 401/403 gates, non-numeric ids falling through to the route's own 400.
 */
import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';

jest.mock('../src/components/auth', () => {
  const actual = jest.requireActual('../src/components/auth');
  return { ...actual, getProfileReadiness: jest.fn() };
});
jest.mock('../src/components/documents', () => {
  const actual = jest.requireActual('../src/components/documents');
  return { ...actual, getDocumentReadiness: jest.fn() };
});
jest.mock('../src/components/applications', () => {
  const actual = jest.requireActual('../src/components/applications');
  return { ...actual, assertOwnership: jest.fn(), isCanonicalProgram: jest.fn() };
});

import { createSubmissionGateRouter } from '../src/submissionGate';
import { errorHandler, notFoundHandler } from '../src/core/errors';
import { assertOwnership, isCanonicalProgram } from '../src/components/applications';
import { getProfileReadiness } from '../src/components/auth';
import { getDocumentReadiness } from '../src/components/documents';

const mockOwnership = assertOwnership as jest.MockedFunction<typeof assertOwnership>;
const mockCanonical = isCanonicalProgram as jest.MockedFunction<typeof isCanonicalProgram>;
const mockProfile = getProfileReadiness as jest.MockedFunction<typeof getProfileReadiness>;
const mockDocuments = getDocumentReadiness as jest.MockedFunction<typeof getDocumentReadiness>;

const APPLICATION = {
  id: 1,
  student_id: 1,
  status: 'draft',
  program_name: 'Architecture',
  submitted_at: null,
  created_at: new Date(),
  updated_at: new Date(),
};

// Gate router first, then a stand-in that reports whether the "service"
// (real: Applications submit/resubmit) would have run.
const app = express();
app.use(express.json());
app.use(createSubmissionGateRouter());
app.post('/api/applications/:id/submit', (_req, res) => {
  res.json({ reachedService: true });
});
app.post('/api/applications/:id/resubmit', (_req, res) => {
  res.json({ reachedService: true, resubmit: true });
});
app.use(notFoundHandler);
app.use(errorHandler);

function tokenFor(userId: number, role: 'student' | 'registrar'): string {
  return jwt.sign({ role }, process.env.JWT_SECRET!, {
    subject: String(userId),
    expiresIn: 3600,
  });
}
const student = tokenFor(1, 'student');
const registrar = tokenFor(9, 'registrar');
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

beforeEach(() => {
  jest.clearAllMocks();
  mockOwnership.mockResolvedValue(APPLICATION as any);
  mockCanonical.mockReturnValue(true);
  mockProfile.mockResolvedValue([]);
  mockDocuments.mockResolvedValue([]);
});

describe('submission gate — pass-through', () => {
  test('submit reaches the service when profile, documents and program are ready', async () => {
    const res = await request(app)
      .post('/api/applications/1/submit')
      .set(bearer(student));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ reachedService: true });
  });

  test('resubmit reaches the service when ready', async () => {
    const res = await request(app)
      .post('/api/applications/1/resubmit')
      .set(bearer(student));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ reachedService: true, resubmit: true });
  });

  test('a non-numeric id falls through to the route (stand-in reached)', async () => {
    const res = await request(app)
      .post('/api/applications/abc/submit')
      .set(bearer(student));
    // The real Applications route answers 400 for this id; the gate must
    // not intercept it — proven here by reaching the stand-in route.
    expect(res.status).toBe(200);
    expect(res.body.reachedService).toBe(true);
    expect(mockOwnership).not.toHaveBeenCalled();
  });
});

describe('submission gate — 409 with missing keys', () => {
  test('incomplete profile blocks with the missing profile keys', async () => {
    mockProfile.mockResolvedValue(['first_name', 'phone']);

    const res = await request(app)
      .post('/api/applications/1/submit')
      .set(bearer(student));

    expect(res.status).toBe(409);
    expect(res.body.missing).toEqual(['first_name', 'phone']);
    expect(res.body.error).toMatch(/missing/i);
  });

  test('missing required documents block with document keys', async () => {
    mockDocuments.mockResolvedValue(['national_id_document']);

    const res = await request(app)
      .post('/api/applications/1/submit')
      .set(bearer(student));

    expect(res.status).toBe(409);
    expect(res.body.missing).toEqual(['national_id_document']);
  });

  test('a non-catalogue program blocks with program_name', async () => {
    mockCanonical.mockReturnValue(false);

    const res = await request(app)
      .post('/api/applications/1/submit')
      .set(bearer(student));

    expect(res.status).toBe(409);
    expect(res.body.missing).toEqual(['program_name']);
  });

  test('all failures aggregate in profile → documents → program order', async () => {
    mockProfile.mockResolvedValue(['first_name']);
    mockDocuments.mockResolvedValue([
      'national_id_document',
      'education_certificate_document',
    ]);
    mockCanonical.mockReturnValue(false);

    const res = await request(app)
      .post('/api/applications/1/resubmit')
      .set(bearer(student));

    expect(res.status).toBe(409);
    expect(res.body.missing).toEqual([
      'first_name',
      'national_id_document',
      'education_certificate_document',
      'program_name',
    ]);
  });

  test('the readiness ports receive the caller and application ids', async () => {
    mockProfile.mockResolvedValue(['gender']);
    await request(app).post('/api/applications/7/submit').set(bearer(student));
    expect(mockProfile).toHaveBeenCalledWith(1);
    expect(mockDocuments).toHaveBeenCalledWith(7);
    expect(mockOwnership).toHaveBeenCalledWith(7, 1);
  });
});

describe('submission gate — authorization and errors', () => {
  test('without a token → 401 (service never reached)', async () => {
    const res = await request(app).post('/api/applications/1/submit');
    expect(res.status).toBe(401);
    expect(mockOwnership).not.toHaveBeenCalled();
  });

  test('registrar token → 403', async () => {
    const res = await request(app)
      .post('/api/applications/1/submit')
      .set(bearer(registrar));
    expect(res.status).toBe(403);
  });

  test('not-owned application → 404 before any readiness detail is read', async () => {
    const { AppError } = jest.requireActual('../src/core/errors');
    mockOwnership.mockRejectedValue(new AppError('Application not found', 404));

    const res = await request(app)
      .post('/api/applications/1/submit')
      .set(bearer(student));

    expect(res.status).toBe(404);
    expect(res.body.error).toMatch(/not found/i);
    expect(mockProfile).not.toHaveBeenCalled();
    expect(mockDocuments).not.toHaveBeenCalled();
  });

  test('a readiness port failure propagates as a server error', async () => {
    mockProfile.mockRejectedValue(new Error('database down'));
    const res = await request(app)
      .post('/api/applications/1/submit')
      .set(bearer(student));
    expect(res.status).toBe(500);
  });
});
