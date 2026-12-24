/**
 * Authentication Component — middleware (provided ports).
 *
 * - `authenticate`: validates the Bearer JWT and attaches `req.user`.
 * - `requireRole(...roles)`: role authorization (403 when the role mismatches).
 * - `verifyToken(token)` lives in service.ts and is re-exported via index.ts.
 */
import { NextFunction, Request, Response } from 'express';
import { AppError } from '../../core/errors';
import { verifyToken } from './service';
import { AuthUser, Role } from './types';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      /** Set by `authenticate` after a valid JWT is verified. */
      user?: AuthUser;
    }
  }
}

/**
 * Extract the Bearer token or throw 401.
 * HTTP authentication schemes are case-insensitive (RFC 7235), so
 * "Bearer", "bearer" and "BEARER" are all accepted.
 */
function extractBearerToken(req: Request): string {
  const header = req.headers.authorization;
  if (typeof header !== 'string') {
    throw new AppError('Authentication required', 401);
  }
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  if (!match) {
    // Missing header, wrong scheme, or an empty/garbled token.
    throw new AppError('Authentication required', 401);
  }
  return match[1];
}

/** Authentication middleware: valid JWT → req.user, otherwise 401. */
export function authenticate(req: Request, _res: Response, next: NextFunction): void {
  try {
    const token = extractBearerToken(req);
    req.user = verifyToken(token);
    next();
  } catch (err) {
    next(err);
  }
}

/**
 * Role authorization middleware factory (internal port `requireRole`).
 * Must run after `authenticate`. Student-only routes: requireRole('student'),
 * registrar-only routes: requireRole('registrar').
 */
export function requireRole(...roles: Role[]) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.user) {
      next(new AppError('Authentication required', 401));
      return;
    }
    if (!roles.includes(req.user.role)) {
      next(new AppError('Forbidden: insufficient role', 403));
      return;
    }
    next();
  };
}
