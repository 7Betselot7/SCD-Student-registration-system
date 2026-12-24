/**
 * Centralized error handling (shared core infrastructure).
 * Components throw AppError; the error middleware translates it to a JSON
 * response. Unexpected errors are logged server-side and returned as a
 * generic 500 so internals never leak to clients.
 */
import { Request, Response, NextFunction } from 'express';

export class AppError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number = 500,
  ) {
    super(message);
    this.name = 'AppError';
  }
}

/** 404 fallback for unknown routes. */
export function notFoundHandler(req: Request, res: Response): void {
  res.status(404).json({ error: `Not found: ${req.method} ${req.path}` });
}

/**
 * Wraps an async route handler so rejected promises reach the error
 * middleware (Express 4 does not catch them automatically).
 */
export function asyncHandler(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>,
) {
  return (req: Request, res: Response, next: NextFunction): void => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

/** Final error middleware — must be registered last. */
export function errorHandler(
  err: unknown,
  _req: Request,
  res: Response,
  _next: NextFunction,
): void {
  if (err instanceof AppError) {
    res.status(err.statusCode).json({ error: err.message });
    return;
  }

  // Body-parser JSON syntax errors carry a statusCode on the error object.
  const maybeStatus =
    typeof err === 'object' && err !== null && 'statusCode' in err
      ? Number((err as { statusCode: unknown }).statusCode)
      : NaN;
  if (Number.isFinite(maybeStatus) && maybeStatus >= 400 && maybeStatus < 500) {
    res.status(maybeStatus).json({ error: 'Invalid request body' });
    return;
  }

  console.error('Unhandled error:', err);
  res.status(500).json({ error: 'Internal server error' });
}
