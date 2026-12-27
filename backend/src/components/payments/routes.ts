/**
 * Payment Adapter component — HTTP routes (provided interface part).
 *
 * POST /api/applications/:applicationId/payments   initiate fee payment (student, owner)
 * POST /api/payments/:paymentId/verify             verify against Chapa API (student, owner)
 * GET  /api/payments/:paymentId/receipt            persistent receipt (owner | registrar)
 * GET  /api/applications/:applicationId/payments   payment history + fee (owner | registrar)
 * POST /api/webhooks/chapa                         Chapa webhook (signature-authenticated;
 *                                                  see ./webhook.ts, mounted in app.ts)
 *
 * The verify endpoint asks Chapa for the AUTHORITATIVE status — the browser
 * return parameters are never trusted to move state. Identity always comes
 * from `req.user` (authenticate middleware) — bodies never supply
 * student_id, ownership, payment status, amount, currency or transaction ids.
 */
import { Router } from 'express';
import { asyncHandler, AppError } from '../../core/errors';
import { authenticate, requireRole } from '../auth';
import { configuredFee } from './verification';
import * as service from './service';

export const paymentsRouter = Router();

/** Path param → positive safe integer, else 400 (project convention). */
function parseId(raw: string, what: string): number {
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new AppError(`Invalid ${what}`, 400);
  }
  return id;
}

paymentsRouter.post(
  '/api/applications/:applicationId/payments',
  authenticate,
  requireRole('student'), // registrars → 403, missing token → 401
  asyncHandler(async (req, res) => {
    // Request body is deliberately ignored: amount/currency/refs are
    // server-generated (mass-assignment protection).
    const result = await service.initiate(
      parseId(req.params.applicationId, 'application id'),
      req.user!.userId,
    );
    res.status(201).json(result);
  }),
);

paymentsRouter.post(
  '/api/payments/:paymentId/verify',
  authenticate,
  requireRole('student'), // verification applies state → owner student only
  asyncHandler(async (req, res) => {
    const result = await service.verify(
      parseId(req.params.paymentId, 'payment id'),
      req.user!.userId,
    );
    res.json(result);
  }),
);

paymentsRouter.get(
  '/api/applications/:applicationId/payments',
  authenticate, // students see own records; registrars may view any application's
  asyncHandler(async (req, res) => {
    const payments = await service.list(
      parseId(req.params.applicationId, 'application id'),
      req.user!.userId,
      req.user!.role,
    );
    // The configured fee is server-side truth (never client-supplied).
    res.json({ payments, fee: configuredFee() });
  }),
);

paymentsRouter.get(
  '/api/payments/:paymentId/receipt',
  authenticate, // owner students + registrars (same rule as the list endpoint)
  asyncHandler(async (req, res) => {
    const receipt = await service.getReceipt(
      parseId(req.params.paymentId, 'payment id'),
      req.user!.userId,
      req.user!.role,
    );
    res.json({ receipt });
  }),
);
