/**
 * Review Workflow component — public interface (the component's "ball").
 *
 * Provided interface:
 *   - reviewRouter : REST endpoint POST /api/applications/:id/review
 *   - decide(applicationId, decision, comment, decidedBy) : internal port
 *
 * Required interface (sockets): o-Auth (authenticate, requireRole),
 * o-Applications (getById, changeStatus), core/EventBus (publish
 * review.decided).
 */
export { reviewRouter } from './routes';
export { decide } from './service';
export type { Decision } from './types';
