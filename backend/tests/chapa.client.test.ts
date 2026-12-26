/**
 * Chapa client — unit tests for the REAL verifyPayment() response parser.
 *
 * Global `fetch` is mocked (no network ever leaves the process; setupEnv
 * pins CHAPA_BASE_URL to a non-routable host as well). Covers the v2
 * verify response shape the live provider actually returns:
 *   - `data.chapa_reference` is the ACTUAL Chapa reference (the fix —
 *     `processor_reference` is often an empty string on v2),
 *   - `data.payment_method` is parsed for the receipt,
 *   - `data.service_fee` (integer cents) passes through for validation,
 *   - 404 → NOT_FOUND, 4xx/5xx → ChapaUnavailableError.
 */
import {
  ChapaUnavailableError,
  verifyPayment,
} from '../src/components/payments/chapa';

const realFetch = global.fetch;

/** Body shaped exactly like the live Chapa v2 verify response. */
function successBody(overrides: Record<string, unknown> = {}): unknown {
  return {
    success: true,
    message: 'Verification successful',
    data: {
      status: 'SUCCESS',
      amount: '512500',
      service_fee: 12500,
      currency: 'ETB',
      payment_method: 'telebirr',
      chapa_reference: 'HCVi3ZQVq3fd',
      processor_reference: '',
      merchant_reference: 'scd1230-801',
      ...overrides,
    },
  };
}

function mockFetchOnce(status: number, body: unknown): jest.Mock {
  const mock = jest.fn(async () =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    }),
  );
  global.fetch = mock as unknown as typeof fetch;
  return mock;
}

afterEach(() => {
  global.fetch = realFetch;
});

describe('verifyPayment response parsing (REAL client)', () => {
  test('v2 SUCCESS body: actual chapa_reference + payment_method + fee', async () => {
    const mock = mockFetchOnce(200, successBody());

    const result = await verifyPayment('scd1230-801');

    expect(mock).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      status: 'SUCCESS',
      amountMinor: 512500,
      serviceFeeMinor: 12500,
      currency: 'ETB',
      paymentMethod: 'telebirr',
      merchantReference: 'scd1230-801',
      // THE FIX: the live response carries the real ref in chapa_reference
      // while processor_reference is "" — the receipt must show HCVi….
      processorReference: 'HCVi3ZQVq3fd',
    });
  });

  test('empty payment_method → null (not reported)', async () => {
    mockFetchOnce(200, successBody({ payment_method: '' }));

    const result = await verifyPayment('scd1-1');
    expect(result.paymentMethod).toBeNull();
    expect(result.processorReference).toBe('HCVi3ZQVq3fd');
  });

  test('no chapa_reference → falls back to processor_reference', async () => {
    mockFetchOnce(
      200,
      successBody({ chapa_reference: undefined, processor_reference: 'PROC-9' }),
    );

    const result = await verifyPayment('scd1-1');
    expect(result.processorReference).toBe('PROC-9');
  });

  test('no chapa_reference nor processor_reference → legacy reference', async () => {
    mockFetchOnce(
      200,
      successBody({ chapa_reference: undefined, processor_reference: undefined, reference: 'REF-3' }),
    );

    const result = await verifyPayment('scd1-1');
    expect(result.processorReference).toBe('REF-3');
  });

  test('HTTP 404 → NOT_FOUND with null fee/method/reference', async () => {
    mockFetchOnce(404, { message: 'Payment not found' });

    const result = await verifyPayment('scd-missing');
    expect(result).toMatchObject({
      status: 'NOT_FOUND',
      amountMinor: null,
      serviceFeeMinor: null,
      processorReference: null,
      paymentMethod: null,
      merchantReference: 'scd-missing',
    });
  });

  test('HTTP 500 → ChapaUnavailableError (ambiguous, retried later)', async () => {
    mockFetchOnce(500, { message: 'internal error' });

    await expect(verifyPayment('scd1-1')).rejects.toBeInstanceOf(ChapaUnavailableError);
  });

  test('HTTP 401 → ChapaUnavailableError (config problem, retried later)', async () => {
    mockFetchOnce(401, { message: 'invalid key' });

    await expect(verifyPayment('scd1-1')).rejects.toBeInstanceOf(ChapaUnavailableError);
  });
});
