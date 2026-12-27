/**
 * API client (centralized request + error handling).
 *
 * Security decisions (Task 11):
 * - The bearer token is held in memory (set by AuthContext) and sent only
 *   as an `Authorization: Bearer` header. It is never logged and never
 *   included in error messages.
 * - 401 handling is centralized HERE: only a request that actually sent a
 *   bearer token (`auth: true` with a token present) may trigger the
 *   session-expired path. Login/registration pass `auth: false`, so bad
 *   credentials surface as ordinary ApiError values and never clear a
 *   session or redirect.
 * - Backend error bodies are `{ error: string }` (see core/errors.ts).
 */

const API_BASE = import.meta.env.VITE_API_BASE ?? '/api';

/** HTTP error carrying the status code and the backend's message. */
export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    /**
     * Stage 1 submission gate (409): readiness keys that blocked the
     * transition (e.g. 'national_id_document'). Absent on ordinary errors.
     */
    public readonly missing?: string[],
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

/** Session token in memory only — persisted by AuthContext under scd.session.v1. */
let authToken: string | null = null;

/** Invoked only when a request that SENT a token receives HTTP 401. */
let sessionExpiredHandler: (() => void) | null = null;

export function setAuthToken(token: string | null): void {
  authToken = token;
}

export function setSessionExpiredHandler(handler: (() => void) | null): void {
  sessionExpiredHandler = handler;
}

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  /** JSON body (serialized with Content-Type: application/json). */
  body?: unknown;
  /** Multipart body for uploads; when set, `body` is ignored. */
  formData?: FormData;
  /**
   * false = deliberately unauthenticated request (login, registration).
   * Defaults to true: send the current token if one exists.
   */
  auth?: boolean;
  signal?: AbortSignal;
}

/** JSON body of a failed response, or null when it is not JSON. */
async function parseErrorBody(response: Response): Promise<Record<string, unknown> | null> {
  try {
    const data = (await response.json()) as unknown;
    if (data !== null && typeof data === 'object') return data as Record<string, unknown>;
  } catch {
    // Non-JSON body — caller falls back to the generic message.
  }
  return null;
}

const SESSION_EXPIRED_MESSAGE = 'Your session has expired. Please sign in again.';

/**
 * Handle a non-2xx response. A 401 counts as an expired session ONLY when
 * a bearer token was actually attached to the request. The body is read
 * exactly once: `{ error }` for the message, and on a 409 the Stage 1
 * gate's `missing` readiness keys (when present) ride along on the error.
 */
async function toApiError(response: Response, sentToken: boolean): Promise<ApiError> {
  const body = await parseErrorBody(response);
  const message =
    body && typeof body.error === 'string' && body.error.length > 0
      ? body.error
      : `Request failed (${response.status})`;

  if (response.status === 401 && sentToken) {
    sessionExpiredHandler?.();
    return new ApiError(SESSION_EXPIRED_MESSAGE, 401);
  }

  let missing: string[] | undefined;
  if (
    response.status === 409 &&
    Array.isArray(body?.missing) &&
    body.missing.every((key) => typeof key === 'string')
  ) {
    missing = body.missing as string[];
  }
  return new ApiError(message, response.status, missing);
}

/** Perform a JSON (or multipart) request against the backend. */
export async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const { method = 'GET', body, formData, auth = true, signal } = options;
  const sentToken = auth && authToken !== null;

  const headers: Record<string, string> = {};
  if (sentToken) headers.Authorization = `Bearer ${authToken}`;

  let payload: BodyInit | undefined;
  if (formData !== undefined) {
    // Browser sets the multipart boundary itself — never set Content-Type.
    payload = formData;
  } else if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }

  const response = await fetch(`${API_BASE}${path}`, {
    method,
    headers,
    body: payload,
    signal,
  });

  if (!response.ok) throw await toApiError(response, sentToken);
  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

export interface DownloadedFile {
  blob: Blob;
  filename: string;
}

/** RFC 5987-aware filename from Content-Disposition. */
function filenameFromDisposition(value: string | null): string {
  if (value === null) return 'document';
  const star = /filename\*=UTF-8''([^;]+)/i.exec(value);
  if (star) {
    try {
      return decodeURIComponent(star[1]);
    } catch {
      // Malformed percent-encoding — fall through.
    }
  }
  const plain = /filename="([^"]+)"/i.exec(value);
  return plain !== null ? plain[1] : 'document';
}

/**
 * Download a file with the bearer token attached (the document download
 * route requires authentication, so a plain <a href> cannot be used).
 */
export async function requestBlob(
  path: string,
  options: { signal?: AbortSignal } = {},
): Promise<DownloadedFile> {
  const sentToken = authToken !== null;
  const headers: Record<string, string> = {};
  if (sentToken) headers.Authorization = `Bearer ${authToken}`;

  const response = await fetch(`${API_BASE}${path}`, {
    headers,
    signal: options.signal,
  });

  if (!response.ok) throw await toApiError(response, sentToken);
  return {
    blob: await response.blob(),
    filename: filenameFromDisposition(response.headers.get('Content-Disposition')),
  };
}
