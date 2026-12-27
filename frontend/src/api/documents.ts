/**
 * Documents API — Document Management component endpoints.
 * Uploads use multipart field "file" (PDF/JPEG/PNG, max 5 MB) plus the
 * optional Stage 1 text field "category" (national_id |
 * education_certificate); downloads require the bearer token, so they go
 * through requestBlob().
 */
import { request, requestBlob, type DownloadedFile } from './client';
import type { DocumentCategory, SafeDocument } from '../types';

export function listDocuments(
  applicationId: number,
  signal?: AbortSignal,
): Promise<{ documents: SafeDocument[] }> {
  return request<{ documents: SafeDocument[] }>(`/applications/${applicationId}/documents`, { signal });
}

/**
 * Upload one file under the multipart field name "file". A category makes
 * it a required-slot document (a new national_id soft-replaces the
 * previous active one on the server).
 */
export function uploadDocument(
  applicationId: number,
  file: File,
  category?: DocumentCategory,
): Promise<{ document: SafeDocument }> {
  const formData = new FormData();
  formData.append('file', file);
  if (category !== undefined) formData.append('category', category);
  return request<{ document: SafeDocument }>(`/applications/${applicationId}/documents`, {
    method: 'POST',
    formData,
  });
}

/** Authenticated download → blob + original filename. */
export function downloadDocument(documentId: number): Promise<DownloadedFile> {
  return requestBlob(`/documents/${documentId}/download`);
}
