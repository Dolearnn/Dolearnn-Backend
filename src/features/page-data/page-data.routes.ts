import express, { Router } from 'express';
import { z } from 'zod';
import { AppError, asyncHandler } from '../../lib/http';
import { requireAuth } from '../../middleware/auth';
import { loadPageData } from './page-data.service';

/*
 * POST /api/page-data: the one call a signed-in page makes for its data.
 *
 * The token comes in a plain-text body, not a header. A browser asks permission
 * first (an extra trip to the server) before it sends a header or JSON to
 * another site, and over a phone network that trip costs as much as the answer.
 * The token is checked the same way as everywhere else, and is never in the
 * address, so it is not logged.
 */
const bodySchema = z.object({
  token: z.string().min(1).max(4000),
  parts: z.array(z.string().min(1).max(120)).min(1).max(20),
  guestKey: z.string().uuid().optional(),
});

export const pageDataRoutes = Router();

pageDataRoutes.post(
  '/',
  express.text({ type: 'text/plain', limit: '10kb' }),
  (req, _res, next) => {
    try {
      req.body = bodySchema.parse(JSON.parse(req.body));
    } catch {
      return next(new AppError(400, 'Send { token, parts } as plain text'));
    }
    req.headers.authorization = `Bearer ${req.body.token}`;
    return next();
  },
  requireAuth,
  asyncHandler(async (req, res) => {
    const { parts, guestKey } = req.body as z.infer<typeof bodySchema>;
    res.set('Cache-Control', 'no-store');
    res.json(await loadPageData(req.user!, parts, { guestKey }));
  }),
);
