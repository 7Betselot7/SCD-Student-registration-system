/**
 * Document Management component — service.
 *
 * Responsibilities: upload validation (type/size/content), safe local
 * storage bookkeeping, ownership authorization through Application
 * Management's ports, list and download resolution.
 *
 * Component boundaries:
 *   - requires Authentication (`Role` type only; HTTP middleware lives in routes)
 *   - requires Application Management (`assertOwnership`, `getById` ports)
 *   - owns ALL reads/writes of the `documents` table via its repository
 *   - never reads the `applications` table directly
 */
import fs from 'fs';
import path from 'path';
import { AppError } from '../../core/errors';
import { config } from '../../core/config';
import * as applications from '../applications';
import type { Role } from '../auth';
import { documentsRepository } from './repository';
import {
  DocumentCategory,
  DocumentRow,
  SafeDocument,
  isDocumentCategory,
  toSafeDocument,
} from './types';

/** Maximum upload size — matches the documents.size_bytes CHECK (5 × 1024 × 1024). */
export const MAX_FILE_SIZE = 5 * 1024 * 1024;

/** Allowed extensions and the MIME type each one MUST claim. */
export const ALLOWED_TYPES = {
  '.pdf': 'application/pdf',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
} as const;
export type AllowedExt = keyof typeof ALLOWED_TYPES;

/** File signatures (magic bytes) checked against the stored content. */
const MAGIC_SIGNATURES: ReadonlyArray<readonly [Buffer, string]> = [
  [Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d]), 'application/pdf'], // %PDF-
  [Buffer.from([0xff, 0xd8, 0xff]), 'image/jpeg'], // JPEG SOI
  [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), 'image/png'],
];

/** Best-effort file removal (orphan cleanup / validation failures). */
async function removeStoredFile(filePath: string): Promise<void> {
  await fs.promises.unlink(filePath).catch(() => undefined);
}

/**
 * Read the first bytes of a stored file and identify its real type.
 * Returns null when the content matches none of the allowed signatures.
 */
async function sniffContentType(filePath: string): Promise<string | null> {
  const handle = await fs.promises.open(filePath, 'r');
  try {
    const buffer = Buffer.alloc(8);
    const { bytesRead } = await handle.read(buffer, 0, 8, 0);
    const head = buffer.subarray(0, bytesRead);
    for (const [magic, mimeType] of MAGIC_SIGNATURES) {
      if (head.subarray(0, magic.length).equals(magic)) return mimeType;
    }
    return null;
  } finally {
    await handle.close();
  }
}

/**
 * Resolve a stored_name from the database to an absolute path inside the
 * upload directory. The basename guard rejects any name containing a path
 * separator or `..`, so even a tampered database row can never reach an
 * arbitrary filesystem location.
 */
export function buildStoragePath(storedName: string): string {
  if (
    storedName.length === 0 ||
    storedName.includes('..') ||
    path.basename(storedName) !== storedName
  ) {
    throw new AppError('Document not found', 404);
  }
  return path.join(config.uploadDir, storedName);
}

/**
 * Upload a document for an application owned by the student.
 *
 * The file has already been written to the upload directory by Multer.
 * Every rejection after that point (ownership, empty/oversized file,
 * content/type mismatch, database failure) deletes the stored file so no
 * orphan is left behind.
 *
 * Stage 1: an optional `category` ('national_id' | 'education_certificate')
 * classifies the upload. A National ID upload is inserted inactive and then
 * promoted in a single UPDATE that deactivates any previous active row —
 * the soft-replace keeps old rows downloadable for history.
 */
async function upload(
  applicationId: number,
  userId: number,
  file: Express.Multer.File,
  category: DocumentCategory | null = null,
): Promise<SafeDocument> {
  if (!file) {
    throw new AppError('A file is required (multipart field "file")', 400);
  }
  try {
    // Ownership port: 404 when the application does not exist or belongs
    // to another student (existence is not leaked).
    await applications.assertOwnership(applicationId, userId);

    // Rejected after Multer stored the file → the catch below removes it.
    if (category !== null && !isDocumentCategory(category)) {
      throw new AppError(
        'Invalid document category. Allowed: national_id, education_certificate',
        400,
      );
    }

    if (file.size === 0) {
      throw new AppError('The uploaded file is empty', 400);
    }
    if (file.size > MAX_FILE_SIZE) {
      throw new AppError('File exceeds the 5 MB limit', 413);
    }
    if (file.originalname.length > 255) {
      throw new AppError('Filename is too long (max 255 characters)', 400);
    }

    // Extension is trusted only after Multer's fileFilter matched it with
    // the claimed MIME type; the real content must still match it.
    const ext = path.extname(file.originalname).toLowerCase() as AllowedExt;
    const expectedType = ALLOWED_TYPES[ext];
    const detectedType = await sniffContentType(file.path);
    if (!expectedType || detectedType !== expectedType) {
      throw new AppError(
        'File contents do not match the declared file type',
        400,
      );
    }

    const input = {
      applicationId,
      originalName: file.originalname,
      storedName: path.basename(file.path),
      mimeType: expectedType,
      sizeBytes: file.size,
      uploadedBy: userId,
      category,
    };

    let row: DocumentRow;
    if (category === 'national_id') {
      // Insert inactive first (never trips the partial unique index on
      // active rows), then promote — one statement makes it the only one.
      const inserted = await documentsRepository.create({ ...input, isActive: false });
      const promoted = await documentsRepository.promoteAsOnlyNationalId(
        applicationId,
        inserted.id,
      );
      if (!promoted) {
        // The row disappeared between insert and promote (only possible
        // if the application was deleted) — treat as a clean failure.
        throw new AppError('Application was modified by another request', 409);
      }
      row = promoted;
    } else {
      row = await documentsRepository.create({ ...input, isActive: true });
    }
    return toSafeDocument(row);
  } catch (err) {
    // The file was already on disk — remove it on any failure path.
    if (file.path) await removeStoredFile(file.path);
    throw err;
  }
}

/**
 * List documents of an application. Students only see their own applications
 * (ownership port → 404 otherwise); registrars may list any application that
 * exists (getById port → 404 when missing).
 */
async function list(
  applicationId: number,
  userId: number,
  role: Role,
): Promise<SafeDocument[]> {
  if (role === 'registrar') {
    await applications.getById(applicationId); // 404 when the application is missing
  } else {
    await applications.assertOwnership(applicationId, userId);
  }
  const rows = await documentsRepository.listByApplication(applicationId);
  return rows.map(toSafeDocument);
}

/**
 * Resolve a document for download. Students must own the document's
 * application (404 otherwise — another student's documents are never
 * revealed); registrars may download any document for review.
 * Returns the public metadata plus the verified on-disk path.
 */
async function resolveDownload(
  documentId: number,
  userId: number,
  role: Role,
): Promise<{ document: SafeDocument; storagePath: string }> {
  const row = await documentsRepository.findById(documentId);
  if (!row) {
    throw new AppError('Document not found', 404);
  }
  if (role !== 'registrar') {
    await applications.assertOwnership(row.application_id, userId);
  }
  const storagePath = buildStoragePath(row.stored_name);
  try {
    await fs.promises.access(storagePath, fs.constants.R_OK);
  } catch {
    // Row exists but the file is gone from disk.
    throw new AppError('Document file not found', 404);
  }
  return { document: toSafeDocument(row), storagePath };
}

/**
 * Public component port for other components (e.g. Review Workflow):
 * metadata of every document belonging to an application.
 *
 * This port performs NO authorization — the caller is responsible for its
 * own access rules. HTTP routes must use list() instead.
 */
export async function listByApplication(
  applicationId: number,
): Promise<SafeDocument[]> {
  const rows = await documentsRepository.listByApplication(applicationId);
  return rows.map(toSafeDocument);
}

/**
 * Internal port `getDocumentReadiness(applicationId) → missing keys`
 * consumed by the submission gate (src/submissionGate.ts). An application
 * is document-ready when it has at least one ACTIVE National ID and one
 * ACTIVE education certificate; legacy NULL-category rows never count.
 * No authorization here — the gate runs after the ownership check.
 */
export async function getDocumentReadiness(applicationId: number): Promise<string[]> {
  const categories = await documentsRepository.listActiveCategories(applicationId);
  const missing: string[] = [];
  if (!categories.includes('national_id')) missing.push('national_id_document');
  if (!categories.includes('education_certificate')) {
    missing.push('education_certificate_document');
  }
  return missing;
}

export const documentsService = {
  upload,
  list,
  resolveDownload,
  listByApplication,
};
