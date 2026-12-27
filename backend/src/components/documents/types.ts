/**
 * Document Management component — shared types.
 *
 * A document row always belongs to exactly one application and records who
 * uploaded it. `stored_name` is the random filename on disk and is INTERNAL:
 * it never appears in API responses (see toSafeDocument).
 *
 * Stage 1 categories: 'national_id' (at most one ACTIVE row per
 * application — replaced rows are deactivated, not deleted) and
 * 'education_certificate' (any number). NULL = legacy row uploaded before
 * categories existed; it never satisfies submission readiness.
 */

/** Upload categories accepted by POST /api/applications/:id/documents. */
export type DocumentCategory = 'national_id' | 'education_certificate';

export function isDocumentCategory(value: unknown): value is DocumentCategory {
  return value === 'national_id' || value === 'education_certificate';
}

/** Full row of the `documents` table (internal use only). */
export interface DocumentRow {
  id: number;
  application_id: number;
  /** Client-provided filename, kept only as metadata for display/download. */
  original_name: string;
  /** Random filename on disk inside the upload directory (never a path). */
  stored_name: string;
  /** One of: application/pdf | image/jpeg | image/png. */
  mime_type: string;
  size_bytes: number;
  uploaded_by: number;
  category: DocumentCategory | null;
  is_active: boolean;
  replaced_at: Date | string | null;
  created_at: Date;
}

/** Public view of a document — no storage details are ever exposed. */
export interface SafeDocument {
  id: number;
  application_id: number;
  original_name: string;
  mime_type: string;
  size_bytes: number;
  uploaded_by: number;
  category: DocumentCategory | null;
  is_active: boolean;
  created_at: Date;
}

/** Strip internal fields before any API response or component port result. */
export function toSafeDocument(row: DocumentRow): SafeDocument {
  return {
    id: row.id,
    application_id: row.application_id,
    original_name: row.original_name,
    mime_type: row.mime_type,
    size_bytes: row.size_bytes,
    uploaded_by: row.uploaded_by,
    category: row.category ?? null,
    is_active: row.is_active ?? true,
    created_at: row.created_at,
  };
}
