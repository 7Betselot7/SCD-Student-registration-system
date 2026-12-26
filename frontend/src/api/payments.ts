/**
 * Payments API — Payment Adapter component endpoints (Chapa Test Mode).
 * Payments use camelCase DTOs; amounts and currency are always
 * server-generated (the initiate request body is ignored by the backend).
 */
import { request } from './client';
import type { Application, PaymentReceipt, SafePayment } from '../types';

/** Server-configured fee the next initiation will charge. */
export interface PaymentFee {
  amount: number;
  currency: string;
}

/** POST — open the Chapa hosted checkout for an approved application. */
export function initiatePayment(
  applicationId: number,
): Promise<{ payment: SafePayment; application: Application }> {
  return request<{ payment: SafePayment; application: Application }>(
    `/applications/${applicationId}/payments`,
    { method: 'POST' },
  );
}

/** Verification result — the backend asked Chapa, never the browser. */
export interface VerifyResult {
  payment: SafePayment;
  application: Application;
  /** Provider status exactly as reported (SUCCESS, PENDING, AUTH_NEEDED, …). */
  providerStatus: string;
  /** True when this call changed the payment or application. */
  changed: boolean;
}

/** POST — verify a payment against the Chapa API (owner student). */
export function verifyPayment(paymentId: number): Promise<VerifyResult> {
  return request<VerifyResult>(`/payments/${paymentId}/verify`, { method: 'POST' });
}

/** GET — payment history for one application + the configured fee. */
export function listPayments(
  applicationId: number,
  signal?: AbortSignal,
): Promise<{ payments: SafePayment[]; fee: PaymentFee }> {
  return request<{ payments: SafePayment[]; fee: PaymentFee }>(
    `/applications/${applicationId}/payments`,
    { signal },
  );
}

/** GET — persistent payment receipt (owner student; registrars may read too). */
export function fetchPaymentReceipt(
  paymentId: number,
  signal?: AbortSignal,
): Promise<{ receipt: PaymentReceipt }> {
  return request<{ receipt: PaymentReceipt }>(`/payments/${paymentId}/receipt`, { signal });
}
