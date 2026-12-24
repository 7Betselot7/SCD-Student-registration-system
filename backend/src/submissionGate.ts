/**
 * Submission readiness gate (Stage 1) — shared infrastructure composed at
 * the root, NOT a business component.
 *
 * Mounted in app.ts (via createSubmissionGateRouter) directly in front of
 * the Applications routes for POST /:id/submit and POST /:id/resubmit, so
 * a student action can only transition to `submitted` when ALL of the
 * following hold:
 *
 *   1. the application exists and belongs to the caller (404 otherwise —
 *      same semantics as the Applications service, no existence leak)
 *   2. the student profile is complete (fields + mandatory image)
 *                                    → auth port  getProfileReadiness
 *   3. an active National ID AND an active
 *      education certificate are on file        → documents port getDocumentReadiness
 *   4. program_name is a verified catalogue entry → applications port isCanonicalProgram
 *
 * On failure the response is 409 { error, missing: [...] } — the `missing`
 * keys are readiness identifiers the frontend maps to friendly labels.
 * Status-transition rules (draft/needs_adjustment only) stay in the
 * Applications service: when readiness passes, that service produces its
 * original, unchanged conflict messages.
 *
 * Component boundaries: this module imports each component's public index
 * (its "ball" interface) and is imported ONLY by app.ts — no component
 * depends on the gate, so the dependency graph stays acyclic. Tests mock
 * this module (jest.mock) to keep DB-free suites DB-free.
 */
import { Router, type NextFunction, type Request, type Response } from 'express';
import { assertOwnership, isCanonicalProgram } from './components/applications';
import { authenticate, getProfileReadiness, requireRole } from './components/auth';
import { getDocumentReadiness } from './components/documents';

/**
 * Express middleware (async, forwards errors). Runs after
 * authenticate + requireRole('student'), so req.user is always present.
 */
export async function submissionGate(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const applicationId = Number(req.params.id);
    // Non-numeric / non-positive ids fall through: the Applications route
    // parses the parameter itself and answers with its canonical 400.
    if (!Number.isSafeInteger(applicationId) || applicationId <= 0) {
      next();
      return;
    }

    // 404 for missing or not-owned — before any readiness detail is read.
    const application = await assertOwnership(applicationId, req.user!.userId);

    const missing: string[] = [
      ...(await getProfileReadiness(req.user!.userId)),
      ...(await getDocumentReadiness(applicationId)),
    ];
    if (!isCanonicalProgram(application.program_name)) {
      missing.push('program_name');
    }

    if (missing.length > 0) {
      res.status(409).json({
        error: 'Application cannot be submitted yet: required information is missing',
        missing,
      });
      return;
    }
    next();
  } catch (err) {
    next(err);
  }
}

/**
 * The gate as a router, mounted in app.ts BEFORE applicationsRouter.
 * POST-only: GETs on the same paths keep falling through to the 404
 * handler exactly as before Stage 1.
 */
export function createSubmissionGateRouter(): Router {
  const router = Router();
  router.post(
    '/api/applications/:id/submit',
    authenticate,
    requireRole('student'),
    submissionGate,
  );
  router.post(
    '/api/applications/:id/resubmit',
    authenticate,
    requireRole('student'),
    submissionGate,
  );
  return router;
}
