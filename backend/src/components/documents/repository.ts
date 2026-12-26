/**
 * Document Management component — repository (sole owner of the documents
 * table). All other components must go through this component's ports.
 */
import { query } from '../../core/db';
import { DocumentCategory, DocumentRow } from './types';

const DOCUMENT_COLUMNS = `id, application_id, original_name, stored_name, mime_type,
               size_bytes, uploaded_by, category, is_active, replaced_at, created_at`;

export interface CreateDocumentInput {
  applicationId: number;
  originalName: string;
  storedName: string;
  mimeType: string;
  sizeBytes: number;
  uploadedBy: number;
  category: DocumentCategory | null;
  /** New National ID rows start inactive and are promoted (see below). */
  isActive: boolean;
}

/**
 * Insert document metadata. Throws on database failure (caller cleans up
 * the already-stored file). The unique_violation on stored_name (UUID
 * collision — practically impossible) surfaces to the caller unchanged.
 */
async function create(input: CreateDocumentInput): Promise<DocumentRow> {
  const { rows } = await query<DocumentRow>(
    `INSERT INTO documents
       (application_id, original_name, stored_name, mime_type, size_bytes,
        uploaded_by, category, is_active)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     RETURNING ${DOCUMENT_COLUMNS}`,
    [
      input.applicationId,
      input.originalName,
      input.storedName,
      input.mimeType,
      input.sizeBytes,
      input.uploadedBy,
      input.category,
      input.isActive,
    ],
  );
  return rows[0];
}

/**
 * Make `documentId` the ONLY active National ID of the application: the
 * new row is activated and every sibling National ID row (previous upload
 * or a concurrent winner) is deactivated with replaced_at set.
 *
 * Runs as ONE UPDATE statement, so under MVCC two concurrent replaces
 * cannot end with two active rows — the last committed statement leaves
 * exactly its own row active (the partial unique index backs this up).
 * Returns the promoted row, or null when the row vanished meanwhile.
 */
async function promoteAsOnlyNationalId(
  applicationId: number,
  documentId: number,
): Promise<DocumentRow | null> {
  const { rows } = await query<DocumentRow>(
    `UPDATE documents
        SET is_active = (id = $2),
            replaced_at = CASE WHEN id = $2 THEN replaced_at ELSE now() END
      WHERE application_id = $1
        AND category = 'national_id'
      RETURNING ${DOCUMENT_COLUMNS}`,
    [applicationId, documentId],
  );
  return rows.find((row) => row.id === documentId) ?? null;
}

/** Fetch one document by id, or null when it does not exist. */
async function findById(id: number): Promise<DocumentRow | null> {
  const { rows } = await query<DocumentRow>(
    `SELECT ${DOCUMENT_COLUMNS} FROM documents WHERE id = $1`,
    [id],
  );
  return rows[0] ?? null;
}

/** All documents of one application, newest first (active + replaced). */
async function listByApplication(applicationId: number): Promise<DocumentRow[]> {
  const { rows } = await query<DocumentRow>(
    `SELECT ${DOCUMENT_COLUMNS}
       FROM documents
      WHERE application_id = $1
      ORDER BY created_at DESC, id DESC`,
    [applicationId],
  );
  return rows;
}

/**
 * Distinct categories with at least one ACTIVE row — the input for the
 * submission-gate readiness check (legacy NULL rows never appear here).
 */
async function listActiveCategories(applicationId: number): Promise<string[]> {
  const { rows } = await query<{ category: string }>(
    `SELECT DISTINCT category
       FROM documents
      WHERE application_id = $1 AND is_active AND category IS NOT NULL`,
    [applicationId],
  );
  return rows.map((row) => row.category);
}

export const documentsRepository = {
  create,
  promoteAsOnlyNationalId,
  findById,
  listByApplication,
  listActiveCategories,
};
