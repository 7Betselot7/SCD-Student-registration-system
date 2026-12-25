/**
 * Review Workflow API — registrar decision endpoint.
 * POST /api/applications/:id/review → `{ application }` (snake_case row).
 * Registrar-only (403 for students); only `submitted` applications can be
 * decided (409 otherwise — surfaced to the caller as-is).
 */
import { request } from './client';
import type { Application, ReviewDecision } from '../types';

/**
 * Apply a decision. An empty/whitespace comment is omitted entirely so the
 * backend stores NULL (its own rules decide whether a comment is required —
 * `return` demands one, max 2000 trimmed characters).
 */
export function reviewApplication(
  id: number,
  decision: ReviewDecision,
  comment?: string,
): Promise<{ application: Application }> {
  const trimmed = comment?.trim();
  return request<{ application: Application }>(`/applications/${id}/review`, {
    method: 'POST',
    body: trimmed ? { decision, comment: trimmed } : { decision },
  });
}
