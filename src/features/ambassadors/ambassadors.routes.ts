import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../lib/http';
import { addAmbassador, endAmbassador, listAmbassadors, markAirtimeSent } from './ambassadors.service';

export const ambassadorAdminRoutes = Router();

const userIdSchema = z.string().trim().min(1).max(64);

ambassadorAdminRoutes.get(
  '/',
  asyncHandler(async (_req, res) => {
    res.json(await listAmbassadors());
  }),
);

ambassadorAdminRoutes.post(
  '/',
  asyncHandler(async (req, res) => {
    const input = z
      .object({
        email: z.string().trim().email('Enter the email they sign in with'),
        school: z.string().trim().min(3, 'Enter their school').max(120),
      })
      .parse(req.body);
    res.status(201).json(await addAmbassador(req.user!, input));
  }),
);

ambassadorAdminRoutes.post(
  '/:userId/end',
  asyncHandler(async (req, res) => {
    res.json(await endAmbassador(req.user!, userIdSchema.parse(req.params.userId)));
  }),
);

ambassadorAdminRoutes.post(
  '/:userId/rewards/:number/sent',
  asyncHandler(async (req, res) => {
    const number = z.coerce.number().int().min(1).max(1000).parse(req.params.number);
    res.json(await markAirtimeSent(req.user!, userIdSchema.parse(req.params.userId), number));
  }),
);
