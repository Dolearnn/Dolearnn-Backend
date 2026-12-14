import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../lib/http';
import { optionalAuth, requireAuth } from '../../middleware/auth';
import { rateLimit, userOrClient } from '../../middleware/rate-limit';
import { learnerIdentity } from '../daily/daily.service';
import { createEvent, listEvents, updateEvent } from './mock-events-admin.service';
import { claimMock, getMockState, startMock, submitMock } from './mock-events.service';

export const mockEventRoutes = Router();

const codeSchema = z.string().trim().min(3).max(12);
const guestKeySchema = z.string().uuid().optional();
// A whole hall can share one internet connection.
const limit = (keyPrefix: string, max: number) =>
  rateLimit({ keyPrefix, windowMs: 15 * 60 * 1000, max, message: 'Too many requests. Please try again soon.', keyGenerator: userOrClient });

mockEventRoutes.get(
  '/:code',
  optionalAuth,
  limit('mock-state', 4000),
  asyncHandler(async (req, res) => {
    const identity = learnerIdentity(req.user, guestKeySchema.parse(req.query.guestKey));
    res.json(await getMockState(codeSchema.parse(req.params.code), identity));
  }),
);

mockEventRoutes.post(
  '/:code/start',
  optionalAuth,
  limit('mock-start', 2000),
  asyncHandler(async (req, res) => {
    const input = z
      .object({ guestKey: guestKeySchema, subjects: z.array(z.string().trim().min(1).max(60)).max(10), source: z.string().trim().max(40).optional() })
      .parse(req.body);
    res.json(await startMock(codeSchema.parse(req.params.code), learnerIdentity(req.user, input.guestKey), input));
  }),
);

mockEventRoutes.post(
  '/:code/submit',
  optionalAuth,
  limit('mock-submit', 4000),
  asyncHandler(async (req, res) => {
    const input = z
      .object({ guestKey: guestKeySchema, answers: z.record(z.string().max(64), z.string().min(1).max(8)) })
      .parse(req.body);
    res.json(await submitMock(codeSchema.parse(req.params.code), learnerIdentity(req.user, input.guestKey), input.answers));
  }),
);

mockEventRoutes.post(
  '/:code/claim',
  requireAuth,
  asyncHandler(async (req, res) => {
    const guestKey = z.string().uuid().parse(req.body?.guestKey);
    const { userId } = learnerIdentity(req.user);
    res.json(userId ? await claimMock(codeSchema.parse(req.params.code), userId, guestKey) : { claimed: false });
  }),
);

// ---------------------------------------------------------------------------
// Admin
// ---------------------------------------------------------------------------

export const mockEventAdminRoutes = Router();

const details = {
  name: z.string().trim().min(3, 'Give the event a name').max(80),
  startsAt: z.coerce.date(),
  endsAt: z.coerce.date(),
  offerPrice: z.number().int().min(100, 'The offer price is too low').max(1_000_000).nullable(),
  offerEndsAt: z.coerce.date().nullable(),
};

mockEventAdminRoutes.get(
  '/',
  asyncHandler(async (_req, res) => {
    res.json(await listEvents());
  }),
);

mockEventAdminRoutes.post(
  '/',
  asyncHandler(async (req, res) => {
    res.status(201).json(await createEvent(req.user!, z.object(details).parse(req.body)));
  }),
);

mockEventAdminRoutes.patch(
  '/:id',
  asyncHandler(async (req, res) => {
    const id = z.string().trim().min(1).max(64).parse(req.params.id);
    res.json(await updateEvent(req.user!, id, z.object(details).parse(req.body)));
  }),
);
