/**
 * Application Management Component — public API (the component's "ball" interface).
 * Other components import ONLY from this file (ARCHITECTURE §5).
 *
 * Provided interface:
 *   - applicationsRouter : REST endpoints (see routes.ts)
 *   - changeStatus(id, nextStatus, reason?, actorId?) : state-machine port
 *       used by Review Workflow and Payment Adapter
 *   - getById(id)         : read port used by Review Workflow / Payment Adapter
 *   - assertOwnership(id, userId) : ownership port used by Document Management
 *   - getReportRows(filters)      : read port used by Report Management
 *   - isCanonicalProgram(name)    : catalogue check used by the submission gate
 *   - PROGRAM_CATALOGUE           : official AASTU undergraduate program list
 *                                  (GET /api/programs)
 *
 * Required interface (sockets): o-Auth (authenticate, requireRole),
 * core/EventBus (publish application.submitted / application.resubmitted).
 */
export { applicationsRouter } from './routes';
export { assertOwnership, changeStatus, getReportRows, getById } from './service';
export { isCanonicalProgram, PROGRAM_CATALOGUE } from './programs';
export type {
  ApplicationRow,
  ApplicationStatus,
  ReportFilters,
  StatusHistoryRow,
} from './types';
