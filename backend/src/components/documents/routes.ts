/**
 * Document Management component — REST endpoints.
 *
 *   POST /api/applications/:applicationId/documents  (student only)
 *   GET  /api/applications/:applicationId/documents
 *   GET  /api/documents/:documentId/download
 *
 * The upload directory is created here at startup; it is NEVER mounted as a
 * public static directory — downloads always go through the authenticated
 * download route.
 */
import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import { Router, type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';
import { AppError } from '../../core/errors';
import { config } from '../../core/config';
import { authenticate, requireRole } from '../auth';
import { ALLOWED_TYPES, MAX_FILE_SIZE, documentsService, type AllowedExt } from './service';
import type { DocumentCategory } from './types';

export const documentsRouter = Router();

/** Ensure the storage directory exists (never served statically). */
fs.mkdirSync(config.uploadDir, { recursive: true });

/**
 * Multer file filter — exported for direct unit tests.
 * Accepts only PDF/JPEG/PNG where the claimed MIME type matches the
 * allow-listed extension; content bytes are verified later in the service.
 */
export function documentFileFilter(
  _req: Express.Request,
  file: Express.Multer.File,
  cb: (error: Error | null, accept?: boolean) => void,
): void {
  const ext = path.extname(file.originalname).toLowerCase();
  const expected = ALLOWED_TYPES[ext as AllowedExt];
  if (!expected || file.mimetype !== expected) {
    cb(new AppError('Unsupported file type. Allowed: PDF, JPEG, PNG', 400));
    return;
  }
  cb(null, true);
}

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => {
      cb(null, config.uploadDir);
    },
    filename: (_req, file, cb) => {
      // Safe unique storage name: random UUID + allow-listed extension.
      // The client filename is NEVER used as a filesystem name.
      const ext = path.extname(file.originalname).toLowerCase();
      cb(null, `${randomUUID()}${ext}`);
    },
  }),
  limits: { fileSize: MAX_FILE_SIZE, files: 1 },
  fileFilter: documentFileFilter,
});

/** Wrap Multer so its errors become the project's AppError responses. */
function handleUpload(req: Request, res: Response, next: NextFunction): void {
  upload.single('file')(req, res, (err: unknown) => {
    if (err instanceof AppError) return next(err);
    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return next(new AppError('File exceeds the 5 MB limit', 413));
      }
      return next(new AppError(`Upload rejected: ${err.message}`, 400));
    }
    if (err) return next(err);
    next();
  });
}

/** Positive-integer path parameter (same convention as Applications). */
function parseId(raw: string, name: string): number {
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new AppError(`Invalid ${name}`, 400);
  }
  return n;
}

/**
 * Validate a path parameter BEFORE Multer stores anything, so an invalid
 * id can never leave an orphaned file on disk. Parsed value → res.locals.
 */
function requireIdParam(name: string) {
  return (req: Request, res: Response, next: NextFunction): void => {
    try {
      res.locals[name] = parseId(req.params[name], name);
      next();
    } catch (err) {
      next(err);
    }
  };
}

/** async/await error propagation for Express handlers. */
function asyncHandler(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<void>,
) {
  return (req: Request, res: Response, next: NextFunction): void => {
    void fn(req, res, next).catch(next);
  };
}

/** RFC 5987-safe Content-Disposition (original name kept as metadata). */
function contentDisposition(originalName: string): string {
  const fallback =
    originalName
      // Keep printable ASCII only, strip quotes/backslashes (header safety).
      .replace(/[^\x20-\x7e]/g, '_')
      .replace(/["\\]/g, '_') || 'document';
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(originalName)}`;
}

// Upload — students only; ownership is enforced by the service port.
// Optional multipart field "category" (national_id | education_certificate);
// absent/empty means an uncategorized (legacy-style) upload.
documentsRouter.post(
  '/api/applications/:applicationId/documents',
  authenticate,
  requireRole('student'),
  requireIdParam('applicationId'),
  handleUpload,
  asyncHandler(async (req, res) => {
    const applicationId = res.locals.applicationId as number;
    if (!req.file) {
      throw new AppError('A file is required (multipart field "file")', 400);
    }
    const rawCategory = req.body?.category;
    const category =
      typeof rawCategory === 'string' && rawCategory.trim().length > 0
        ? (rawCategory.trim() as DocumentCategory)
        : null;
    const document = await documentsService.upload(
      applicationId,
      req.user!.userId,
      req.file,
      category,
    );
    res.status(201).json({ document });
  }),
);

// List — students (own applications) and registrars (any application).
documentsRouter.get(
  '/api/applications/:applicationId/documents',
  authenticate,
  asyncHandler(async (req, res) => {
    const applicationId = parseId(req.params.applicationId, 'applicationId');
    const documents = await documentsService.list(
      applicationId,
      req.user!.userId,
      req.user!.role,
    );
    res.json({ documents });
  }),
);

// Download — authenticated; stream from disk with attachment headers.
// The path is built from the stored_name in the database, never from
// request parameters.
documentsRouter.get(
  '/api/documents/:documentId/download',
  authenticate,
  asyncHandler(async (req, res) => {
    const documentId = parseId(req.params.documentId, 'documentId');
    const { document, storagePath } = await documentsService.resolveDownload(
      documentId,
      req.user!.userId,
      req.user!.role,
    );
    res.setHeader('Content-Type', document.mime_type);
    res.setHeader('Content-Length', String(document.size_bytes));
    res.setHeader(
      'Content-Disposition',
      contentDisposition(document.original_name),
    );
    const stream = fs.createReadStream(storagePath);
    stream.on('error', () => res.destroy());
    stream.pipe(res);
  }),
);
