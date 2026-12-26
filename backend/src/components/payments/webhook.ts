/**
 * Payment Adapter component — Chapa webhook endpoint (provided interface).
 *
 * POST /api/webhooks/chapa — NO JWT: authentication is the HMAC-SHA256
 * signature (`x-chapa-signature`) over the RAW request body with
 * CHAPA_WEBHOOK_SECRET, compared in constant time. Order of operations
 * (security-relevant):
 *
 *   1. secret configured?            no → 503 (Chapa keeps retrying)
 *   2. raw body captured?            no → 503 (retryable server condition)
 *   3. signature present + valid?    no → 401 (never parse unverified data)
 *   4. parse raw JSON                bad → 400
 *   5. mode === 'live'?              yes → 403 (Test Mode only, never live)
 *   6. known payment event?          no → 200 (acknowledge, do not retry)
 *   7. payment known?                no → 404
 *   8. payload amount/currency ok?   no → 400 (never fulfil a mismatch)
 *   9. AUTHORITATIVE verify via API  unavailable → 503 (retryable)
 *  10. terminal event, verify says still pending → 503 (cannot reconcile yet)
 *  11. applyVerification (idempotent, fenced)   → 200
 *
 * The webhook payload itself NEVER moves state — step 9 always re-verifies
 * with the Chapa API first (webhook data is treated as an untrusted hint).
 * Duplicate deliveries are business-idempotent: an already-final payment
 * answers 200 without a second transition or event.
 */
import { createHmac, timingSafeEqual } from 'crypto';
import { Router, type Request } from 'express';
import { config } from '../../core/config';
import { asyncHandler, AppError } from '../../core/errors';
import {
  ChapaUnavailableError,
  ChapaVerification,
  verifyPayment,
} from './chapa';
import * as repository from './repository';
import { dispatchOutbox, recoverOneById } from './recovery';
import { applyVerification } from './verification';

export const chapaWebhookRouter = Router();

/** Express request carrying the raw body captured by express.json's verify. */
type RequestWithRawBody = Request & { rawBody?: Buffer };

/** Events that carry a payment outcome we act on. */
const PAYMENT_EVENTS = new Set([
  'payment.success',
  'payment.failed',
  'payment.cancelled',
  'payment.incomplete',
  'payment.auth_needed',
  'payment.blocked',
]);

/** Events that CLAIM a terminal outcome (must reconcile to a final state). */
const TERMINAL_EVENTS = new Set([
  'payment.success',
  'payment.failed',
  'payment.cancelled',
  'payment.incomplete',
  'payment.blocked',
]);

/**
 * Constant-time signature check. Chapa documents the digest as hex OR
 * base64 — both encodings of the same HMAC are accepted; the comparison
 * never short-circuits on content (length mismatch is decided on length
 * only, which leaks nothing about the secret).
 */
function isValidSignature(rawBody: Buffer, header: string, secret: string): boolean {
  const digest = createHmac('sha256', secret).update(rawBody).digest();
  const candidates = [digest.toString('hex'), digest.toString('base64')];
  const provided = Buffer.from(header.trim(), 'utf8');
  let valid = false;
  for (const candidate of candidates) {
    const expected = Buffer.from(candidate, 'utf8');
    if (expected.length === provided.length && timingSafeEqual(expected, provided)) {
      valid = true; // keep looping: constant work regardless of match
    }
  }
  return valid;
}

/** Read the webhook secret without ever throwing (route maps to 503). */
function webhookSecretOrNull(): string | null {
  try {
    return config.chapaWebhookSecret;
  } catch {
    return null;
  }
}

/** Map a verification the webhook could not obtain onto HTTP. */
function unavailable(err: unknown): AppError {
  if (err instanceof ChapaUnavailableError) {
    return new AppError(`${err.message} — webhook will be retried.`, 503);
  }
  if (err instanceof AppError) return err;
  return new AppError('Payment provider verification failed — webhook will be retried.', 503);
}

chapaWebhookRouter.post(
  '/api/webhooks/chapa',
  asyncHandler(async (req, res) => {
    // 1) Secret — without it no verification is possible: answer 503 so
    //    Chapa keeps the event queued until the deployment is configured.
    const secret = webhookSecretOrNull();
    if (!secret) {
      throw new AppError('Webhook secret is not configured — retry later.', 503);
    }

    // 2) Raw body must have been captured by express.json's verify hook.
    const rawBody = (req as RequestWithRawBody).rawBody;
    if (!rawBody || rawBody.length === 0) {
      throw new AppError('Raw request body is unavailable — retry later.', 503);
    }

    // 3) Signature FIRST — nothing unverified is ever parsed or looked up.
    const signature = req.headers['x-chapa-signature'];
    if (typeof signature !== 'string' || signature.trim() === '') {
      throw new AppError('Missing x-chapa-signature header', 401);
    }
    if (!isValidSignature(rawBody, signature, secret)) {
      throw new AppError('Invalid webhook signature', 401);
    }

    // 4) Parse the (now authenticated) raw body — the parsed req.body is
    //    deliberately NOT used: it may have been re-serialized by express.
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(rawBody.toString('utf8')) as Record<string, unknown>;
    } catch {
      throw new AppError('Malformed webhook payload', 400);
    }

    // 5) Test Mode only — a live-mode event must never move local state.
    if (payload.mode === 'live') {
      throw new AppError('Live-mode events are rejected (Test Mode only)', 403);
    }

    // 6) Only known payment events are acted on; everything else (and any
    //    future event type) is acknowledged with 200 so Chapa stops retrying.
    const event = typeof payload.event === 'string' ? payload.event : '';
    const webhookType = typeof payload.webhook_type === 'string' ? payload.webhook_type : '';
    if (webhookType !== 'payment' || !PAYMENT_EVENTS.has(event)) {
      res.status(200).json({ status: 'ignored', event: event || null });
      return;
    }

    const merchantReference =
      typeof payload.merchant_reference === 'string' ? payload.merchant_reference : '';
    if (merchantReference === '') {
      throw new AppError('Webhook payload has no merchant_reference', 400);
    }

    // 7) Route to OUR payment row (pending or final — retries must find it).
    const payment = await repository.findByMerchantReference(merchantReference);
    if (!payment) {
      throw new AppError(`No payment matches merchant_reference "${merchantReference}"`, 404);
    }

    // 8) Cheap payload-level sanity checks (the verify in step 9 is the
    //    authoritative check; this only rejects obvious forgeries early).
    const payloadCurrency =
      typeof payload.currency === 'string' ? payload.currency.trim().toUpperCase() : null;
    if (payloadCurrency !== null && payloadCurrency !== payment.currency.toUpperCase()) {
      throw new AppError('Webhook currency does not match the payment', 400);
    }
    const payloadAmount = payload.amount;
    if (typeof payloadAmount === 'string' && /^\d+(\.\d+)?$/.test(payloadAmount)) {
      const expectedMinor = Math.round(Number(payment.amount) * 100);
      if (Math.round(Number(payloadAmount)) !== expectedMinor) {
        throw new AppError('Webhook amount does not match the payment', 400);
      }
    }

    // 9) AUTHORITATIVE verification — the payload alone never moves state.
    let verification: ChapaVerification;
    try {
      verification = await verifyPayment(merchantReference);
    } catch (err) {
      throw unavailable(err);
    }
    if (verification.status === 'NOT_FOUND') {
      // Chapa cannot confirm a reference it just notified us about —
      // transient inconsistency: retryable 503, never fulfil.
      throw new AppError('Provider verification could not confirm the reference — retry later.', 503);
    }

    // 10) A terminal claim that the API cannot (yet) confirm is NOT
    //     reconcilable → 503 so Chapa redelivers; non-terminal events
    //     (auth_needed) legitimately leave the payment pending → 200.
    const verifyIsFinal = verification.status !== 'PENDING' && verification.status !== 'AUTH_NEEDED' && verification.status !== 'UNKNOWN';
    if (TERMINAL_EVENTS.has(event) && !verifyIsFinal) {
      throw new AppError(
        `Terminal event "${event}" not yet confirmed by the API (status ${verification.rawStatus}) — retry later.`,
        503,
      );
    }

    // Lazy-finish an interrupted transition BEFORE interpreting a final row.
    if (payment.status !== 'pending') {
      try {
        await recoverOneById(payment.id);
      } catch (err) {
        console.error(`Webhook lazy recovery failed for payment ${payment.id}:`, err);
      }
    }

    const fresh = (await repository.findById(payment.id)) ?? payment;
    const result = await applyVerification(fresh, verification);
    if (result.changed) {
      // Best-effort: a failed dispatch is retried by the periodic sweep.
      try {
        await dispatchOutbox();
      } catch (err) {
        console.error('Payment outbox dispatch failed (will retry on next sweep):', err);
      }
    }

    res.status(200).json({
      status: result.changed ? 'processed' : 'acknowledged',
      providerStatus: result.providerStatus,
    });
  }),
);
