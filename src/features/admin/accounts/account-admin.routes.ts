import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../../lib/http';
import { sendResetLinkAsAdmin } from '../../auth/auth.service';
import { changeEmail, emailToFix } from './change-email';
import { compareAccounts, findDuplicates, mergeAccounts } from './merge-accounts';

export const accountAdminRoutes = Router();

const id = z.string().trim().min(1).max(64);
const userParams = z.object({ userId: id });

// Two accounts of one student. Above /:userId, which would take these addresses.
accountAdminRoutes.get(
  '/duplicates',
  asyncHandler(async (_req, res) => {
    res.json({ pairs: await findDuplicates() });
  }),
);

accountAdminRoutes.get(
  '/compare',
  asyncHandler(async (req, res) => {
    const { first, second } = z.object({ first: id, second: id }).parse(req.query);
    res.json(await compareAccounts(first, second));
  }),
);

accountAdminRoutes.post(
  '/merge',
  asyncHandler(async (req, res) => {
    const input = z.object({ keepId: id, removeId: id, emailFromId: id }).parse(req.body);
    res.json(await mergeAccounts(req.user!, input));
  }),
);

accountAdminRoutes.get(
  '/:userId/email',
  asyncHandler(async (req, res) => {
    res.json(await emailToFix(userParams.parse(req.params).userId));
  }),
);

accountAdminRoutes.put(
  '/:userId/email',
  asyncHandler(async (req, res) => {
    const { email } = z.object({ email: z.string().trim().email('Enter a full email address.').max(200) }).parse(req.body);
    res.json(await changeEmail(req.user!, userParams.parse(req.params).userId, email));
  }),
);

// For a learner who cannot sign in: emails a reset link and returns a WhatsApp
// message with the same link for the admin to send.
accountAdminRoutes.post(
  '/:userId/reset-link',
  asyncHandler(async (req, res) => {
    res.json(await sendResetLinkAsAdmin(userParams.parse(req.params).userId));
  }),
);
