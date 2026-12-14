import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../lib/http';
import { refreshAlertsSoon } from '../alerts/alerts.service';
import { getAiSpendReport, saveAiLimit } from './ai-spend';

/** Admin only (mounted under /api/admin/ai-spend). */
export const aiSpendAdminRoutes = Router();

// Zero switches paid AI off.
const limitSchema = z.object({ monthlyLimitUsd: z.number().int().min(0).max(10_000) });

aiSpendAdminRoutes.get(
  '/',
  asyncHandler(async (_req, res) => {
    res.json({ spend: await getAiSpendReport() });
  }),
);

aiSpendAdminRoutes.put(
  '/limit',
  asyncHandler(async (req, res) => {
    await saveAiLimit(limitSchema.parse(req.body).monthlyLimitUsd);
    refreshAlertsSoon();
    res.json({ spend: await getAiSpendReport() });
  }),
);
