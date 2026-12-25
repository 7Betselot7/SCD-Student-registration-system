/**
 * Notification Component — HTTP routes (provided interface part).
 *
 * GET    /api/notifications            list own notifications (student | registrar)
 * GET    /api/notifications/unread-count   unread count for the caller
 * POST   /api/notifications/read-all   mark every caller's unread row read
 * POST   /api/notifications/:id/read   mark one of the caller's rows read
 *
 * Identity always comes from `req.user` (authenticate middleware): every
 * query is scoped to the JWT subject, so a user can only ever see or change
 * their own notifications. Both roles are allowed — registrars receive
 * fan-out notifications too. There is no role gate beyond authentication.
 *
 * Ownership protection: mark-read filters `WHERE id AND user_id = caller`;
 * a foreign id matches no row → 404 (existence of other users' rows is
 * never revealed).
 */
import { Router } from 'express';
import { asyncHandler, AppError } from '../../core/errors';
import { authenticate } from '../auth';
import * as service from './service';

export const notificationsRouter = Router();

/** Path param → positive safe integer, else 400 (project convention). */
function parseId(raw: string): number {
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new AppError('Invalid notification id', 400);
  }
  return id;
}

notificationsRouter.get(
  '/api/notifications',
  authenticate,
  asyncHandler(async (req, res) => {
    const notifications = await service.listForUser(req.user!.userId);
    res.json({ notifications });
  }),
);

notificationsRouter.get(
  '/api/notifications/unread-count',
  authenticate,
  asyncHandler(async (req, res) => {
    const count = await service.unreadCount(req.user!.userId);
    res.json({ count });
  }),
);

notificationsRouter.post(
  '/api/notifications/read-all',
  authenticate,
  asyncHandler(async (req, res) => {
    // Caller-scoped inside the UPDATE; idempotent (repeat → updated: 0).
    const updated = await service.markAllRead(req.user!.userId);
    res.json({ updated });
  }),
);

notificationsRouter.post(
  '/api/notifications/:id/read',
  authenticate,
  asyncHandler(async (req, res) => {
    const notification = await service.markRead(
      parseId(req.params.id),
      req.user!.userId,
    );
    if (!notification) {
      // Not found OR not owned — identical response for both.
      throw new AppError('Notification not found', 404);
    }
    res.json({ notification });
  }),
);
