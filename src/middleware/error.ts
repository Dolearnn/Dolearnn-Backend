import type { NextFunction, Request, Response } from 'express';
import { ZodError } from 'zod';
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
    return {
      status: error.statusCode,
      body: { message: error.message, ...(error.code ? { code: error.code } : {}) },
    };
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
  return res.status(status).json(body);
}
