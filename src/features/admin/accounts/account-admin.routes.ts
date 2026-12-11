import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../../lib/http';
import { sendResetLinkAsAdmin } from '../../auth/auth.service';

export const accountAdminRoutes = Router();

// For a learner who cannot sign in: emails a reset link and returns a WhatsApp
// message with the same link for the admin to send.
accountAdminRoutes.post(
  '/:userId/reset-link',
  asyncHandler(async (req, res) => {
    const { userId } = z.object({ userId: z.string().trim().min(1).max(64) }).parse(req.params);
    res.json(await sendResetLinkAsAdmin(userId));
  }),
);
