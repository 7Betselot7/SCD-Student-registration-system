/**
 * Payment Adapter component — public interface (the component's "ball").
 *
 * Provided interface:
 *   - paymentsRouter : REST endpoints
 *       POST /api/applications/:applicationId/payments
 *       POST /api/payments/:paymentId/verify      (Chapa API verification)
 *       GET  /api/applications/:applicationId/payments
 *   - chapaWebhookRouter : POST /api/webhooks/chapa (HMAC-signed, no JWT)
 *   - initiate(applicationId, studentId) : internal port
 *   - verify(paymentId, studentId) : internal port
 *   - list(applicationId, userId, role) : internal port
 *   - recoverPayments / reconcilePendingPayments / dispatchOutbox /
 *     runPaymentSweep : reliability sweeps (startup + timer in src/index.ts;
 *     lazy hooks in the service)
 *
 * Required interface (sockets): o-Auth (authenticate, requireRole),
 * o-Applications (assertOwnership, getById, changeStatus), core/EventBus
 * (publishAck payment.confirmed via the outbox dispatcher), Chapa Test Mode
 * (./chapa.ts — the only outbound HTTP; credentials optional at startup,
 * Test-Mode keys only, no real money).
 */
export { paymentsRouter } from './routes';
export { chapaWebhookRouter } from './webhook';
export { initiate, list, verify } from './service';
export {
  dispatchOutbox,
  recoverForApplication,
  recoverOne,
  recoverOneById,
  recoverPayments,
  reconcilePendingPayments,
  runPaymentSweep,
} from './recovery';
export type { PaymentRow, PaymentStatus, SafePayment } from './types';
