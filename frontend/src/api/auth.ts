/**
 * Authentication API — POST /api/auth/register, POST /api/auth/login,
 * GET /api/auth/me and the Stage 1 profile endpoints
 * (GET/PATCH /api/profile, POST /api/profile/image — see docs/openapi.yaml).
 *
 * Registration and login are deliberately UNAUTHENTICATED requests: a 401
 * or 400 from them is an ordinary validation/credential error and must
 * never be mistaken for an expired session (see client.ts).
 */
import { request, requestBlob, type DownloadedFile } from './client';
import type { ProfileEnvelope, ProfileUpdate, SafeUser } from '../types';

export interface RegisterInput {
  name: string;
  email: string;
  password: string;
}

export interface LoginResponse {
  token: string;
  user: SafeUser;
}

/**
 * Public registration — always creates a student.
 * Returns `{ user }` only; the backend issues NO token here, so a session
 * must be established separately by logging in.
 */
export function register(input: RegisterInput): Promise<{ user: SafeUser }> {
  return request<{ user: SafeUser }>('/auth/register', {
    method: 'POST',
    body: input,
    auth: false,
  });
}

/** Validate credentials → `{ token, user }`; the ONLY source of a session. */
export function login(input: { email: string; password: string }): Promise<LoginResponse> {
  return request<LoginResponse>('/auth/login', {
    method: 'POST',
    body: input,
    auth: false,
  });
}

/** Safe profile of the token owner (used to restore a session on boot). */
export function fetchMe(signal?: AbortSignal): Promise<{ user: SafeUser }> {
  return request<{ user: SafeUser }>('/auth/me', { signal });
}

/** Stage 1: profile fields + readiness of the token owner. */
export function fetchProfile(signal?: AbortSignal): Promise<ProfileEnvelope> {
  return request<ProfileEnvelope>('/profile', { signal });
}

/** Stage 1: partial profile update; unknown body keys are ignored. */
export function updateProfile(input: ProfileUpdate): Promise<ProfileEnvelope> {
  return request<ProfileEnvelope>('/profile', { method: 'PATCH', body: input });
}

/** Stage 1: upload/replace the profile image (multipart field "file"). */
export function uploadProfileImage(file: File): Promise<ProfileEnvelope> {
  const formData = new FormData();
  formData.append('file', file);
  return request<ProfileEnvelope>('/profile/image', { method: 'POST', formData });
}

/** Stage 1: authenticated download of the caller's profile image bytes. */
export function downloadProfileImage(): Promise<DownloadedFile> {
  return requestBlob('/profile/image');
}
