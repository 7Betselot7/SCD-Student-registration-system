/**
 * OpenAPI contract-integrity tests (Task 10) — ordinary suite.
 *
 * No HTTP server and no database: these tests validate `docs/openapi.yaml`
 * itself — that it parses as OpenAPI 3.1.0, declares exactly the 31
 * implemented operations (23 from Task 10 + 5 Stage 1 profile/catalogue
 * endpoints + Chapa verify/webhook replacing the removed mock-result), and
 * that every JSON schema it contains compiles under Ajv (JSON Schema
 * 2020-12) with native `#/components/schemas/…` $ref resolution. Response
 * *content* is verified against real traffic in
 * backend/integration/review-payment-flow.test.ts and
 * backend/integration/onboarding.test.ts.
 */
import {
  compileComponentSchema,
  compileResponseSchema,
  getOperation,
  listComponentSchemaNames,
  listJsonResponseEntries,
  listOperations,
  loadSpec,
  type OperationRef,
} from '../integration/openapi-contract';

/** The 31 implemented HTTP operations (mirrors the mounted routers). */
const EXPECTED_OPERATIONS: readonly OperationRef[] = [
  { method: 'get', path: '/api/health' },
  { method: 'post', path: '/api/auth/register' },
  { method: 'post', path: '/api/auth/login' },
  { method: 'get', path: '/api/auth/me' },
  { method: 'get', path: '/api/profile' },
  { method: 'patch', path: '/api/profile' },
  { method: 'post', path: '/api/profile/image' },
  { method: 'get', path: '/api/profile/image' },
  { method: 'get', path: '/api/programs' },
  { method: 'post', path: '/api/applications' },
  { method: 'get', path: '/api/applications' },
  { method: 'get', path: '/api/applications/{id}' },
  { method: 'patch', path: '/api/applications/{id}' },
  { method: 'post', path: '/api/applications/{id}/submit' },
  { method: 'post', path: '/api/applications/{id}/resubmit' },
  { method: 'get', path: '/api/applications/{id}/history' },
  { method: 'post', path: '/api/applications/{applicationId}/documents' },
  { method: 'get', path: '/api/applications/{applicationId}/documents' },
  { method: 'get', path: '/api/documents/{documentId}/download' },
  { method: 'post', path: '/api/applications/{id}/review' },
  { method: 'post', path: '/api/applications/{applicationId}/payments' },
  { method: 'post', path: '/api/payments/{paymentId}/verify' },
  { method: 'get', path: '/api/payments/{paymentId}/receipt' },
  { method: 'post', path: '/api/webhooks/chapa' },
  { method: 'get', path: '/api/applications/{applicationId}/payments' },
  { method: 'get', path: '/api/notifications' },
  { method: 'get', path: '/api/notifications/unread-count' },
  { method: 'post', path: '/api/notifications/read-all' },
  { method: 'post', path: '/api/notifications/{id}/read' },
  { method: 'get', path: '/api/reports/summary' },
  { method: 'get', path: '/api/reports/applications.xlsx' },
];

/**
 * Operations without bearer auth. The webhook is HMAC-signature
 * authenticated instead (never JWT) — documented with `security: []`.
 */
const PUBLIC_OPERATIONS = new Set<string>([
  'get /api/health',
  'post /api/auth/register',
  'post /api/auth/login',
  'post /api/webhooks/chapa',
]);

function operationKey(ref: OperationRef): string {
  return `${ref.method} ${ref.path}`;
}

describe('OpenAPI contract integrity (docs/openapi.yaml)', () => {
  test('parses and declares OpenAPI 3.1.0', () => {
    const spec = loadSpec();
    expect(spec.openapi).toBe('3.1.0');
    expect(Object.keys(spec.paths ?? {}).length).toBeGreaterThan(0);
  });

  test('declares exactly the 31 implemented HTTP operations', () => {
    const actual = listOperations()
      .map(operationKey)
      .sort();
    const expected = EXPECTED_OPERATIONS.map(operationKey).sort();
    expect(actual).toEqual(expected);
  });

  test('every documented JSON response schema compiles under Ajv 2020-12', () => {
    const entries = listJsonResponseEntries();
    // Sanity floor: 31 operations × success + common error responses.
    expect(entries.length).toBeGreaterThanOrEqual(50);
    for (const entry of entries) {
      expect(() =>
        compileResponseSchema(entry.path, entry.method, entry.status),
      ).not.toThrow();
    }
  });

  test('every components schema compiles under Ajv 2020-12', () => {
    const names = listComponentSchemaNames();
    expect(names.length).toBeGreaterThanOrEqual(20);
    for (const name of names) {
      expect(() => compileComponentSchema(name)).not.toThrow();
    }
  });

  test('ApplicationStatus enum is exactly the seven persistent statuses', () => {
    const schema = loadSpec().components?.schemas?.ApplicationStatus as {
      enum?: unknown;
    };
    expect(schema.enum).toEqual([
      'draft',
      'submitted',
      'needs_adjustment',
      'approved',
      'rejected',
      'payment_pending',
      'registered',
    ]);
  });

  test('PaymentStatus enum covers the four payment lifecycle statuses', () => {
    const schema = loadSpec().components?.schemas?.PaymentStatus as {
      enum?: unknown;
    };
    expect(schema.enum).toEqual(['pending', 'confirmed', 'failed', 'cancelled']);
  });

  test('health/register/login/webhook are public; everything else requires bearer auth', () => {
    for (const ref of listOperations()) {
      const key = operationKey(ref);
      const secured = (getOperation(ref.path, ref.method)?.security ?? []).some(
        (requirement) => 'bearerAuth' in requirement,
      );
      if (PUBLIC_OPERATIONS.has(key)) {
        expect(secured).toBe(false);
      } else {
        expect(secured).toBe(true);
      }
    }
  });
});
