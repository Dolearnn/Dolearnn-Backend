import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../lib/http';
import { requireAuth } from '../../middleware/auth';
import { getMyWeek, saveGoal, saveSelfCheck } from './week.service';

/** /api/student/week: the learner's own week. */
export const weekRoutes = Router();
weekRoutes.use(requireAuth);

const whole = (min: number, max: number) => z.coerce.number().int().min(min).max(max);

weekRoutes.get(
  '/',
  asyncHandler(async (req, res) => {
    res.json({ week: await getMyWeek(req.user!) });
  }),
);

weekRoutes.put(
  '/goal',
  asyncHandler(async (req, res) => {
    const input = z.object({ practiceDays: whole(1, 7), classes: whole(0, 5), retakes: whole(0, 5) }).parse(req.body);
    res.json({ goal: await saveGoal(req.user!, input) });
  }),
);

weekRoutes.post(
  '/self-check',
  asyncHandler(async (req, res) => {
    const input = z
      .object({
        confidence: whole(1, 4),
        hardest: z.string().trim().min(2, 'Tell us what was hardest this week').max(200),
        attended: z.enum(['ALL', 'SOME', 'NONE']).optional(),
      })
      .parse(req.body);
    res.status(201).json(await saveSelfCheck(req.user!, input));
  }),
);
