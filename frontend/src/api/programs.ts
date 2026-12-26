/**
 * Programs API — official AASTU undergraduate catalogue (GET /api/programs).
 *
 * Stage 1: the application form must offer these exact program_name
 * values (free-text entry is gone); MSc programmes arrive in a later stage.
 */
import { request } from './client';

export function listPrograms(signal?: AbortSignal): Promise<{ programs: string[] }> {
  return request<{ programs: string[] }>('/programs', { signal });
}
