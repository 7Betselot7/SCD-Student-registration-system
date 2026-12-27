/**
 * Review Workflow component — HTTP routes (provided interface part).
 *
 * POST /api/applications/:id/review   registrar decisions
 *   body { decision: "approve" | "reject" | "return", comment? }
 *
 * Identity always comes from `req.user` (authenticate middleware) — the
 * request body never supplies the deciding registrar.
 */
import { Router } from 'express';
import { asyncHandler, AppError } from '../../core/errors';
import { authenticate, requireRole } from '../auth';
import * as service from './service';

export const reviewRouter = Router();

/** Path param → positive safe integer, else 400 (project convention). */
function parseId(raw: string): number {
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new AppError('Invalid application id', 400);
  }
  return id;
}

reviewRouter.post(
  '/api/applications/:id/review',
  authenticate,
  requireRole('registrar'), // students → 403, missing token → 401
  asyncHandler(async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const application = await service.decide(
      parseId(req.params.id),
      body.decision,
      body.comment,
      req.user!.userId, // actor from the JWT — never from the body
    );
    res.json({ application });
  }),
);
