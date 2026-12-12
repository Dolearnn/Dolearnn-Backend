import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../lib/http';
import { handleWatchFlag, listWatchFlags, reopenWatchFlag, saveWatchSettings } from './watch.service';

/** Admin only (mounted under /api/admin/watch). */
export const watchAdminRoutes = Router();

const whole = (min: number, max: number) => z.coerce.number().int().min(min).max(max);
const settingsSchema = z.object({
  inactiveDays: whole(2, 30),
  failedSignIns: whole(2, 20),
  missedClasses: whole(1, 10),
  scoreDropPoints: whole(5, 50),
  stuckWeeks: whole(1, 8),
  proEndingDays: whole(1, 30),
  freeLimitDays: whole(1, 7),
});

watchAdminRoutes.get(
  '/',
  asyncHandler(async (_req, res) => {
    res.json({ watch: await listWatchFlags() });
  }),
);

watchAdminRoutes.put(
  '/settings',
  asyncHandler(async (req, res) => {
    res.json({ settings: await saveWatchSettings(settingsSchema.parse(req.body)) });
  }),
);

watchAdminRoutes.post(
  '/flags/:id/handle',
  asyncHandler(async (req, res) => {
    const { note } = z.object({ note: z.string().trim().max(300).optional() }).parse(req.body ?? {});
    res.json({ flag: await handleWatchFlag(req.user!.id, String(req.params.id), note) });
  }),
);

watchAdminRoutes.post(
  '/flags/:id/reopen',
  asyncHandler(async (req, res) => {
    res.json({ flag: await reopenWatchFlag(String(req.params.id)) });
  }),
);
