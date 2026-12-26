/**
 * Application Management Component — HTTP routes (provided interface part).
 *
 * GET    /api/programs           verified program catalogue (authenticated)
 * POST   /api/applications              create draft        (student)
 * GET    /api/applications              list own / all      (student | registrar)
 * GET    /api/applications/:id          read one            (owner | registrar)
 * PATCH  /api/applications/:id          edit program_name   (student, draft|needs_adjustment)
 * POST   /api/applications/:id/submit   draft → submitted   (student, owner)
 * POST   /api/applications/:id/resubmit needs_adjustment → submitted (student, owner)
 * GET    /api/applications/:id/history  status history      (owner | registrar)
 *
 * Identity always comes from `req.user` (authenticate middleware) — request
 * bodies never supply student_id, status, id or timestamps.
 */
import { Router } from 'express';
import { asyncHandler, AppError } from '../../core/errors';
import { authenticate, requireRole } from '../auth';
import * as service from './service';
import { PROGRAM_CATALOGUE } from './programs';
import { UpdateApplicationInput } from './types';

export const applicationsRouter = Router();

/** Path param → positive safe integer, else 400. */
function parseId(raw: string): number {
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new AppError('Invalid application id', 400);
  }
  return id;
}

// Verified catalogue backing the searchable program dropdown (Stage 1).
applicationsRouter.get(
  '/api/programs',
  authenticate,
  asyncHandler(async (_req, res) => {
    res.json({ programs: [...PROGRAM_CATALOGUE] });
  }),
);

applicationsRouter.post(
  '/api/applications',
  authenticate,
  requireRole('student'),
  asyncHandler(async (req, res) => {
    const application = await service.create(req.user!.userId, req.body ?? {});
    res.status(201).json({ application });
  }),
);

applicationsRouter.get(
  '/api/applications',
  authenticate,
  asyncHandler(async (req, res) => {
    const applications = await service.list(req.user!.userId, req.user!.role);
    res.json({ applications });
  }),
);

applicationsRouter.get(
  '/api/applications/:id',
  authenticate,
  asyncHandler(async (req, res) => {
    const application = await service.get(
      parseId(req.params.id),
      req.user!.userId,
      req.user!.role,
    );
    res.json({ application });
  }),
);

applicationsRouter.patch(
  '/api/applications/:id',
  authenticate,
  requireRole('student'),
  asyncHandler(async (req, res) => {
    const application = await service.update(
      parseId(req.params.id),
      req.user!.userId,
      (req.body ?? {}) as UpdateApplicationInput,
    );
    res.json({ application });
  }),
);

applicationsRouter.post(
  '/api/applications/:id/submit',
  authenticate,
  requireRole('student'),
  asyncHandler(async (req, res) => {
    const application = await service.submit(parseId(req.params.id), req.user!.userId);
    res.json({ application });
  }),
);

applicationsRouter.post(
  '/api/applications/:id/resubmit',
  authenticate,
  requireRole('student'),
  asyncHandler(async (req, res) => {
    const application = await service.resubmit(parseId(req.params.id), req.user!.userId);
    res.json({ application });
  }),
);

applicationsRouter.get(
  '/api/applications/:id/history',
  authenticate,
  asyncHandler(async (req, res) => {
    const history = await service.getHistory(
      parseId(req.params.id),
      req.user!.userId,
      req.user!.role,
    );
    res.json({ history });
  }),
);
