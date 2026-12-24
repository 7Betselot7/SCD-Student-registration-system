/**
 * Applications API — Application Management component endpoints.
 * Responses carry snake_case application rows exactly as the backend
 * serializes them (see docs/openapi.yaml).
 */
import { request } from './client';
import type { Application, StatusHistoryEntry } from '../types';

export function listApplications(signal?: AbortSignal): Promise<{ applications: Application[] }> {
  return request<{ applications: Application[] }>('/applications', { signal });
}

export function getApplication(id: number, signal?: AbortSignal): Promise<{ application: Application }> {
  return request<{ application: Application }>(`/applications/${id}`, { signal });
}

/** Create a draft; only `program_name` is read by the backend. */
export function createApplication(programName: string): Promise<{ application: Application }> {
  return request<{ application: Application }>('/applications', {
    method: 'POST',
    body: { program_name: programName },
  });
}

/** Edit program_name — allowed only while draft or needs_adjustment. */
export function updateApplication(id: number, programName: string): Promise<{ application: Application }> {
  return request<{ application: Application }>(`/applications/${id}`, {
    method: 'PATCH',
    body: { program_name: programName },
  });
}

/** draft → submitted (owner only). */
export function submitApplication(id: number): Promise<{ application: Application }> {
  return request<{ application: Application }>(`/applications/${id}/submit`, { method: 'POST' });
}

/** needs_adjustment → submitted (owner only). */
export function resubmitApplication(id: number): Promise<{ application: Application }> {
  return request<{ application: Application }>(`/applications/${id}/resubmit`, { method: 'POST' });
}

/** Status history, oldest first (owner | registrar). */
export function getHistory(id: number, signal?: AbortSignal): Promise<{ history: StatusHistoryEntry[] }> {
  return request<{ history: StatusHistoryEntry[] }>(`/applications/${id}/history`, { signal });
}
