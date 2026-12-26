/**
 * Payment Adapter component — Chapa Test Mode API client (Hosted Checkout v2).
 *
 * Responsibilities (ALL outbound Chapa HTTP lives here — no other module
 * calls fetch for payments):
 *   - initializeHosted()  POST /v2/payments/hosted   (Bearer test key,
 *     Idempotency-Key header, integer minor-unit amount, merchant_reference
 *     ≤ 20 chars) → hosted checkout URL,
 *   - verifyPayment()     GET  /v2/payments/{merchantReference}/verify
 *     → authoritative status (SUCCESS/PENDING/AUTH_NEEDED/FAILED/CANCELLED/
 *     INCOMPLETE/BLOCKED, upper-case).
 *
 * Rules enforced here:
 *   - TEST MODE ONLY: credentials must be CHAPA_TEST_… (config validates);
 *     live keys can never reach the network,
 *   - secrets are read lazily and NEVER logged or returned to callers,
 *   - every request has a hard timeout; a timeout/network error is reported
 *     as AMBIGUOUS (the caller must NOT fail the payment — the request may
 *     have reached Chapa; retry with the same Idempotency-Key),
 *   - a definite 4xx rejection of the init request is reported separately
 *     (the request was refused before any checkout exists).
 *
 * This module performs NO local state changes: it only talks to Chapa.
 */
import { config } from '../../core/config';
import { AppError } from '../../core/errors';

/** Hard timeout for every Chapa call (ms). */
const REQUEST_TIMEOUT_MS = 10_000;

/** Result of a hosted-checkout initialization. */
export interface ChapaInitResult {
  /** Hosted checkout URL the browser must be redirected to. */
  checkoutUrl: string;
  /** Provider-side reference when Chapa returns one (informational). */
  reference: string | null;
}

/** Input for initializeHosted — all values server-generated. */
export interface ChapaInitInput {
  /** Integer minor units (cents): 5000 ETB → 500000. */
  amountMinor: number;
  currency: string;
  /** Our idempotent reference, ≤ 20 chars, unique per attempt. */
  merchantReference: string;
  /** Idempotency-Key header value — REUSED verbatim on retry. */
  idempotencyKey: string;
  returnUrl: string;
  /** Optional payer details (from the student profile; never secrets). */
  email?: string | null;
  firstName?: string | null;
  lastName?: string | null;
}

/** Authoritative verification outcome (upper-case provider statuses). */
export type ChapaVerifyStatus =
  | 'SUCCESS'
  | 'PENDING'
  | 'AUTH_NEEDED'
  | 'FAILED'
  | 'CANCELLED'
  | 'INCOMPLETE'
  | 'BLOCKED'
  /** Reference unknown to Chapa (verify 404) — see callers for handling. */
  | 'NOT_FOUND'
  | 'UNKNOWN';

export interface ChapaVerification {
  status: ChapaVerifyStatus;
  /** Raw status string exactly as returned by Chapa (for diagnostics). */
  rawStatus: string;
  /** Integer minor units when the provider reported them. */
  amountMinor: number | null;
  /**
   * Chapa's fee for this transaction in integer minor units (verify payload
   * `service_fee`), when the provider reported one; null = not reported.
   *
   * The hosted checkout returns the GROSS customer amount in `amountMinor`
   * (initialized amount + service fee) with the fee itemised separately —
   * established for merchant_reference `scd1230-801`: 512500 − 12500 =
   * 500000, exactly the amount we initialized. Reconciliation therefore
   * subtracts this fee before comparing against our registration fee
   * (see verification.assertMatchesPayment).
   *
   * Optional so historical/fixture verifications without the field behave
   * as "not reported" (exact-amount comparison); `verifyPayment` always
   * populates it.
   */
  serviceFeeMinor?: number | null;
  /**
   * Provider payment method (e.g. `telebirr`, `card`) when the verify
   * response reports one — persisted for the receipt (migration 007).
   * Optional: absent/empty → not reported.
   */
  paymentMethod?: string | null;
  currency: string | null;
  merchantReference: string | null;
  processorReference: string | null;
  checkoutUrl: string | null;
}

/**
 * The provider could not be reached / returned a server error / timed out —
 * AMBIGUOUS: the caller must keep the payment pending and let the client
 * retry (same idempotency key) or the reconciliation sweep verify later.
 */
export class ChapaUnavailableError extends Error {
  readonly retryable = true;
  constructor(message: string) {
    super(message);
    this.name = 'ChapaUnavailableError';
  }
}

/**
 * Chapa definitively refused the initialization request (4xx validation
 * error): no checkout exists for it, retrying the same request cannot help.
 */
export class ChapaRejectionError extends Error {
  readonly retryable = false;
  readonly providerStatus: number;
  constructor(message: string, providerStatus: number) {
    super(message);
    this.name = 'ChapaRejectionError';
    this.providerStatus = providerStatus;
  }
}

/**
 * Test-Mode credentials for outbound calls. Throws a 503-mapped AppError
 * when unset (backend still starts; payment ops fail safely with a useful
 * message) and rejects non-Test-Mode keys (config getter enforces the
 * CHAPA_TEST_ prefix / rejects CHAPA_LIVE_).
 */
function requireCredentials(): { privateKey: string; baseUrl: string } {
  try {
    return { privateKey: config.chapaPrivateKey, baseUrl: config.chapaBaseUrl };
  } catch (err) {
    throw new AppError(err instanceof Error ? err.message : 'Payment provider is not configured', 503);
  }
}

/**
 * True when a Test-Mode private key is configured. The reconciliation sweep
 * uses this to no-op silently when the deployment has no Chapa credentials
 * (tests, CI, docs-only runs) — never a startup requirement.
 */
export function isChapaConfigured(): boolean {
  try {
    requireCredentials();
    return true;
  } catch {
    return false;
  }
}

/**
 * Browser return URL for hosted checkout: must be an ABSOLUTE https://
 * URL. Chapa redirects the student's browser there over the public
 * internet — a plain-http localhost/LAN address is unreachable from
 * Chapa's side (and silently wrong), so a missing or non-https value
 * fails initiation with 503 instead of ever being used. Read lazily so
 * the backend still starts without it; only initiation is blocked.
 */
function requireReturnUrl(): string {
  const raw = config.chapaReturnUrl;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new AppError(
      'CHAPA_RETURN_URL is not configured as an absolute URL. For local testing run an ' +
        'HTTPS tunnel (e.g. `ngrok http 8080`) and set ' +
        'CHAPA_RETURN_URL=https://<tunnel-host>/#/payment-return in .env.',
      503,
    );
  }
  if (parsed.protocol !== 'https:') {
    throw new AppError(
      `CHAPA_RETURN_URL must use https:// (configured protocol: ${parsed.protocol}). ` +
        'Plain http:// return URLs are never used — run an HTTPS tunnel for local testing.',
      503,
    );
  }
  return raw;
}

/**
 * Fail fast (AppError 503) when Test Mode credentials are missing or not
 * test-scoped, or when the browser return URL is missing / not https://.
 * Called by initiate BEFORE any local state change so a misconfigured
 * deployment never creates stuck pending payments and never redirects a
 * student to an unreachable http://localhost URL.
 */
export function assertChapaConfigured(): void {
  requireCredentials();
  requireReturnUrl();
}

/** Integer minor units from a decimal amount (5000.00 → 500000). */
export function toMinorUnits(amount: number): number {
  return Math.round(amount * 100);
}

/** Fetch with a hard timeout; maps network/timeouts to a typed error. */
async function chapaFetch(
  url: string,
  init: RequestInit,
  what: string,
): Promise<{ ok: boolean; status: number; body: unknown }> {
  let response: Response;
  try {
    response = await fetch(url, {
      ...init,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    // Timeout / DNS / reset — AMBIGUOUS for init (the request may have
    // reached Chapa); never reported as a definite rejection.
    throw new ChapaUnavailableError(
      `Chapa ${what} request failed before a response was received ` +
        `(${err instanceof Error ? err.message : String(err)})`,
    );
  }

  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    body = null; // non-JSON body (5xx HTML, empty 204, …)
  }

  if (!response.ok && response.status >= 500) {
    throw new ChapaUnavailableError(
      `Chapa ${what} returned ${response.status} (server error)`,
    );
  }
  return { ok: response.ok, status: response.status, body };
}

/** Chapa error message from a response body, if present. */
function providerMessage(body: unknown): string | null {
  if (typeof body !== 'object' || body === null) return null;
  const message = (body as { message?: unknown }).message;
  return typeof message === 'string' && message.trim() !== '' ? message : null;
}

/**
 * POST /v2/payments/hosted — create (or idempotently REUSE) the hosted
 * checkout for one attempt. Passing the SAME Idempotency-Key + payload on a
 * retry returns the original checkout instead of creating a second one.
 *
 * Errors:
 *   - AppError 503        → credentials missing / not Test Mode,
 *   - ChapaRejectionError → definite 4xx validation refusal (no checkout),
 *   - ChapaUnavailableError → timeout / network / 5xx / 401 / 403 / 429
 *     (AMBIGUOUS — caller keeps the payment pending and retries).
 */
export async function initializeHosted(input: ChapaInitInput): Promise<ChapaInitResult> {
  const { privateKey, baseUrl } = requireCredentials();

  if (input.merchantReference.length > 20) {
    throw new AppError('merchant_reference exceeds 20 characters', 500);
  }
  if (!Number.isInteger(input.amountMinor) || input.amountMinor < 100) {
    throw new AppError('Chapa amount must be an integer ≥ 100 minor units', 500);
  }

  const { ok, status, body } = await chapaFetch(
    `${baseUrl}/v2/payments/hosted`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${privateKey}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': input.idempotencyKey,
      },
      body: JSON.stringify({
        amount: String(input.amountMinor), // integer cents as string
        currency: input.currency,
        merchant_reference: input.merchantReference,
        return_url: input.returnUrl,
        ...(input.email ? { email: input.email } : {}),
        ...(input.firstName || input.lastName
          ? { first_name: input.firstName ?? '', last_name: input.lastName ?? '' }
          : {}),
      }),
    },
    'initialization',
  );

  if (!ok) {
    // Auth/config problems (401/403) and rate limits (429) are environment
    // issues: keep the attempt resumable (caller keeps the payment pending
    // and retries with the SAME idempotency key once fixed).
    if (status === 401 || status === 403 || status === 429) {
      throw new ChapaUnavailableError(
        providerMessage(body) ?? `Chapa initialization could not be authorized (HTTP ${status})`,
      );
    }
    // Validation refusals (400/404/409/…) are definite answers for THIS
    // request: no checkout was created and retrying cannot help.
    throw new ChapaRejectionError(
      providerMessage(body) ?? `Chapa initialization rejected (HTTP ${status})`,
      status,
    );
  }

  const data =
    typeof body === 'object' && body !== null && 'data' in body
      ? ((body as { data?: unknown }).data as Record<string, unknown> | undefined)
      : (body as Record<string, unknown> | null);
  const checkoutUrl =
    (typeof data?.checkout_url === 'string' && data.checkout_url) ||
    (typeof data?.checkoutUrl === 'string' && data.checkoutUrl) ||
    null;
  if (!checkoutUrl || !/^https?:\/\//i.test(checkoutUrl)) {
    throw new ChapaUnavailableError('Chapa initialization returned no checkout URL');
  }
  const reference =
    typeof data?.reference === 'string' && data.reference !== '' ? data.reference : null;

  return { checkoutUrl, reference };
}

/**
 * GET /v2/payments/{merchantReference}/verify — authoritative status.
 * NEVER throws for "unknown reference": that is reported as NOT_FOUND so
 * callers decide (sweep keeps the payment pending and retries; webhook
 * answers 503). Network/5xx problems throw ChapaUnavailableError
 * (retryable).
 */
export async function verifyPayment(merchantReference: string): Promise<ChapaVerification> {
  const { privateKey, baseUrl } = requireCredentials();

  const { ok, status, body } = await chapaFetch(
    `${baseUrl}/v2/payments/${encodeURIComponent(merchantReference)}/verify`,
    {
      method: 'GET',
      headers: { Authorization: `Bearer ${privateKey}` },
    },
    'verification',
  );

  if (status === 404) {
    return {
      status: 'NOT_FOUND',
      rawStatus: 'NOT_FOUND',
      amountMinor: null,
      serviceFeeMinor: null,
      currency: null,
      merchantReference,
      processorReference: null,
      paymentMethod: null,
      checkoutUrl: null,
    };
  }
  if (!ok) {
    // 401/403 (config) or other 4xx/5xx — cannot verify right now.
    throw new ChapaUnavailableError(
      providerMessage(body) ?? `Chapa verification failed (HTTP ${status})`,
    );
  }

  const data =
    typeof body === 'object' && body !== null && 'data' in body
      ? ((body as { data?: unknown }).data as Record<string, unknown> | undefined)
      : (body as Record<string, unknown> | null);

  const rawStatus =
    (typeof data?.status === 'string' && data.status) ||
    (typeof (body as { status?: unknown })?.status === 'string' &&
      ((body as { status: string }).status as string)) ||
    '';
  const normalized = rawStatus.trim().toUpperCase();

  const known: readonly string[] = [
    'SUCCESS',
    'PENDING',
    'AUTH_NEEDED',
    'FAILED',
    'CANCELLED',
    'INCOMPLETE',
    'BLOCKED',
  ];
  const statusValue: ChapaVerifyStatus = known.includes(normalized)
    ? (normalized as ChapaVerifyStatus)
    : normalized === ''
      ? 'UNKNOWN'
      : 'UNKNOWN';

  const amountRaw = data?.amount;
  const amountMinor =
    typeof amountRaw === 'string' && /^\d+(\.\d+)?$/.test(amountRaw)
      ? Math.round(Number(amountRaw))
      : typeof amountRaw === 'number' && Number.isFinite(amountRaw)
        ? Math.round(amountRaw)
        : null;

  // Chapa's service fee (integer cents per the v2 docs). Absent/null/empty
  // → null ("not reported"). A PRESENT but malformed value (wrong type,
  // non-numeric string, non-finite number) → NaN so validation REJECTS it
  // as invalid instead of silently treating it as "no fee". Fractional and
  // negative numbers are kept as-is for validation to reject explicitly.
  const feeRaw = data?.service_fee;
  let serviceFeeMinor: number | null = null;
  if (feeRaw !== undefined && feeRaw !== null) {
    if (typeof feeRaw === 'string' && feeRaw.trim() === '') {
      serviceFeeMinor = null;
    } else if (typeof feeRaw === 'number' || typeof feeRaw === 'string') {
      const feeNum = typeof feeRaw === 'number' ? feeRaw : Number(feeRaw);
      serviceFeeMinor = Number.isFinite(feeNum) ? feeNum : NaN;
    } else {
      serviceFeeMinor = NaN; // boolean / object / array → invalid
    }
  }

  return {
    status: statusValue,
    rawStatus: rawStatus || 'UNKNOWN',
    amountMinor,
    serviceFeeMinor,
    currency:
      typeof data?.currency === 'string' && data.currency.trim() !== ''
        ? data.currency.trim().toUpperCase()
        : null,
    merchantReference:
      typeof data?.merchant_reference === 'string' && data.merchant_reference !== ''
        ? data.merchant_reference
        : typeof data?.merchantReference === 'string' && data.merchantReference !== ''
          ? data.merchantReference
          : null,
    processorReference:
      // The ACTUAL Chapa reference lives in `data.chapa_reference` on v2
      // verify responses (e.g. HCVi3ZQVq3fd); `processor_reference` is a
      // separate field that is often empty. Read both (plus the legacy
      // `reference`) so receipts and tx_id carry the real provider ref.
      typeof data?.chapa_reference === 'string' && data.chapa_reference !== ''
        ? data.chapa_reference
        : typeof data?.processor_reference === 'string' && data.processor_reference !== ''
          ? data.processor_reference
          : typeof data?.reference === 'string' && data.reference !== ''
            ? data.reference
            : null,
    paymentMethod:
      typeof data?.payment_method === 'string' && data.payment_method.trim() !== ''
        ? data.payment_method.trim()
        : null,
    checkoutUrl:
      typeof data?.checkout_url === 'string' && data.checkout_url !== ''
        ? data.checkout_url
        : null,
  };
}
