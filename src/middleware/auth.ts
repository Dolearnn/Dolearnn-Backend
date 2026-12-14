import jwt from 'jsonwebtoken';
import type { NextFunction, Request, Response } from 'express';
import { AccountStatus, type Role } from '@prisma/client';
import { env } from '../config/env';
import { AppError } from '../lib/http';
import { prisma } from '../lib/prisma';

interface AuthTokenPayload {
  sub: string;
  email: string;
  role: string;
  tokenVersion: number;
}

export async function requireAuth(
  req: Request,
  _res: Response,
  next: NextFunction,
) {
  const header = req.header('authorization');
  const token = header?.startsWith('Bearer ') ? header.slice(7) : null;

  if (!token) {
    return next(new AppError(401, 'Authentication required'));
  }

  if (!env.JWT_SECRET) return next(new AppError(500, 'JWT_SECRET is not configured'));
  let payload: AuthTokenPayload;
  try {
    payload = jwt.verify(token, env.JWT_SECRET) as AuthTokenPayload;
  } catch {
    return next(new AppError(401, 'Invalid or expired token'));
  }

  try {
    const user = await prisma.user.findUnique({
      where: { id: payload.sub },
      select: {
        id: true,
        email: true,
        role: true,
        status: true,
        tokenVersion: true,
      },
    });

    if (!user || user.status !== AccountStatus.ACTIVE) {
      return next(new AppError(401, 'Invalid or expired token'));
    }

    if (user.tokenVersion !== payload.tokenVersion || user.role !== payload.role) {
      return next(new AppError(401, 'Invalid or expired token'));
    }

    req.user = {
      id: user.id,
      email: user.email,
      role: user.role as never,
    };
    return next();
  } catch (error) {
    // The database could not answer. That says nothing about the token, and a
    // 401 here would sign everyone out whenever the site is busy.
    return next(error);
  }
}

/** Recognises a signed-in user if there is one; visitors carry on as guests. */
export function optionalAuth(req: Request, res: Response, next: NextFunction) {
  void requireAuth(req, res, (error?: unknown) => {
    const guest = !error || (error instanceof AppError && error.statusCode === 401);
    return guest ? next() : next(error);
  });
}

export function requireRole(...roles: Role[]) {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (!req.user) {
      return next(new AppError(401, 'Authentication required'));
    }

    if (!roles.includes(req.user.role)) {
      return next(new AppError(403, 'You do not have permission to do this'));
    }

    return next();
  };
}
