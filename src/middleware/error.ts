import type { NextFunction, Request, Response } from 'express';
import { ZodError } from 'zod';
import { noteError, noteTurnedAway } from '../features/uptime/traffic';
import { BUSY_MESSAGE, isDatabaseBusy } from '../lib/busy';
import { AppError } from '../lib/http';

export function notFoundHandler(req: Request, _res: Response, next: NextFunction) {
  next(new AppError(404, `Route not found: ${req.method} ${req.originalUrl}`));
}

/** The status and body a failed request is answered with. Unexpected errors are logged. */
export function errorResponse(error: unknown): { status: number; body: Record<string, unknown> } {
  if (error instanceof ZodError) {
    return { status: 400, body: { message: 'Validation failed', issues: error.flatten() } };
  }

  if (error instanceof AppError) {
    if (error.code === 'BUSY') noteTurnedAway();
    else if (error.statusCode >= 500) noteError();
    return {
      status: error.statusCode,
      body: {
        message: error.message,
        ...(error.code ? { code: error.code } : {}),
        ...(error.retryAfter ? { retryAfter: error.retryAfter } : {}),
      },
    };
  }

  noteError();
  // No BUSY code: part of the work may be done, so it is not sent again by itself.
  if (isDatabaseBusy(error)) {
    console.error('[busy] database:', (error as Error).message.trim().split('\n').pop());
    return { status: 503, body: { message: BUSY_MESSAGE, retryAfter: 5 } };
  }

  console.error(error);
  return { status: 500, body: { message: 'Something went wrong' } };
}

export function errorHandler(
  error: unknown,
  _req: Request,
  res: Response,
  _next: NextFunction,
) {
  const { status, body } = errorResponse(error);
  if (body.retryAfter) res.set('Retry-After', String(body.retryAfter));
  return res.status(status).json(body);
}
