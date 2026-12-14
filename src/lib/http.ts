import type { NextFunction, Request, Response } from 'express';

export class AppError extends Error {
  statusCode: number;
  // A stable name the frontend can act on, e.g. "PLAN_LIMIT".
  code?: string;
  // Seconds until it is worth trying again.
  retryAfter?: number;

  constructor(statusCode: number, message: string, code?: string, retryAfter?: number) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

export function asyncHandler(
  handler: (req: Request, res: Response, next: NextFunction) => Promise<unknown>,
) {
  return (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve(handler(req, res, next)).catch(next);
  };
}
