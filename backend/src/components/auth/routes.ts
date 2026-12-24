/**
 * Authentication Component — HTTP routes (provided interface part).
 *
 * POST   /api/auth/register   public — always creates a student
 * POST   /api/auth/login      public — returns JWT + safe profile
 * GET    /api/auth/me         authenticated — safe profile of the token owner
 * GET    /api/profile         authenticated — student profile + readiness
 * PATCH  /api/profile         authenticated — partial profile update
 * POST   /api/profile/image   authenticated — upload/replace profile image
 * GET    /api/profile/image   authenticated — stream the profile image
 */
import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import { Router, type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';
import { AppError, asyncHandler } from '../../core/errors';
import { config } from '../../core/config';
import { authenticate } from './middleware';
import * as service from './service';

export const authRouter = Router();

/** Profile-image storage lives beside the document uploads, never public. */
const profileImageDir = path.join(config.uploadDir, 'profile-images');
fs.mkdirSync(profileImageDir, { recursive: true });

/** JPEG/PNG only — content bytes are verified again in the service. */
function profileImageFilter(
  _req: Express.Request,
  file: Express.Multer.File,
  cb: (error: Error | null, accept?: boolean) => void,
): void {
  const ext = path.extname(file.originalname).toLowerCase();
  const allowed = ['.jpg', '.jpeg', '.png'];
  const expected =
    ext === '.png' ? 'image/png' : ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : null;
  if (!allowed.includes(ext) || file.mimetype !== expected) {
    cb(new AppError('Unsupported profile image type. Allowed: JPEG, PNG', 400));
    return;
  }
  cb(null, true);
}

const profileUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, profileImageDir),
    filename: (_req, file, cb) => {
      // Random UUID filename — the client name is never used on disk.
      const ext = path.extname(file.originalname).toLowerCase();
      cb(null, `${randomUUID()}${ext}`);
    },
  }),
  limits: { fileSize: service.PROFILE_IMAGE_MAX_BYTES, files: 1 },
  fileFilter: profileImageFilter,
});

/** Wrap Multer so its errors become the project's AppError responses. */
function handleProfileUpload(req: Request, res: Response, next: NextFunction): void {
  profileUpload.single('file')(req, res, (err: unknown) => {
    if (err instanceof AppError) return next(err);
    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return next(new AppError('File exceeds the 2 MB limit', 413));
      }
      return next(new AppError(`Upload rejected: ${err.message}`, 400));
    }
    if (err) return next(err);
    next();
  });
}

authRouter.post(
  '/api/auth/register',
  asyncHandler(async (req, res) => {
    // service.register hardcodes role='student'; req.body.role is never read.
    const user = await service.register(req.body ?? {});
    res.status(201).json({ user });
  }),
);

authRouter.post(
  '/api/auth/login',
  asyncHandler(async (req, res) => {
    const result = await service.login(req.body ?? {});
    res.json(result); // { token, user }
  }),
);

authRouter.get(
  '/api/auth/me',
  authenticate,
  asyncHandler(async (req, res) => {
    const user = await service.getProfile(req.user!.userId);
    res.json({ user });
  }),
);

// --- Student profile (Stage 1) -------------------------------------------

authRouter.get(
  '/api/profile',
  authenticate,
  asyncHandler(async (req, res) => {
    const result = await service.getStudentProfile(req.user!.userId);
    res.json(result); // { profile, readiness }
  }),
);

authRouter.patch(
  '/api/profile',
  authenticate,
  asyncHandler(async (req, res) => {
    const result = await service.updateStudentProfile(
      req.user!.userId,
      (req.body ?? {}) as Record<string, unknown>,
    );
    res.json(result);
  }),
);

authRouter.post(
  '/api/profile/image',
  authenticate,
  handleProfileUpload,
  asyncHandler(async (req, res) => {
    if (!req.file) {
      throw new AppError('A file is required (multipart field "file")', 400);
    }
    const result = await service.setProfileImage(req.user!.userId, req.file);
    res.json(result);
  }),
);

authRouter.get(
  '/api/profile/image',
  authenticate,
  asyncHandler(async (req, res) => {
    const { storagePath, mimeType } = await service.getProfileImage(req.user!.userId);
    res.setHeader('Content-Type', mimeType);
    res.setHeader('Content-Disposition', 'inline');
    const stream = fs.createReadStream(storagePath);
    stream.on('error', () => res.destroy());
    stream.pipe(res);
  }),
);
