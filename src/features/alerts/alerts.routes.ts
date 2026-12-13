import { Router } from 'express';
import { asyncHandler } from '../../lib/http';
import { handleAdminAlert, listAdminAlerts, reopenAdminAlert } from './alerts.service';

/** Admin only (mounted under /api/admin/alerts). */
export const alertAdminRoutes = Router();

alertAdminRoutes.get(
  '/',
  asyncHandler(async (_req, res) => {
    res.json({ alerts: await listAdminAlerts() });
  }),
);

alertAdminRoutes.post(
  '/:id/handle',
  asyncHandler(async (req, res) => {
    res.json({ alert: await handleAdminAlert(req.user!.id, String(req.params.id)) });
  }),
);

alertAdminRoutes.post(
  '/:id/reopen',
  asyncHandler(async (req, res) => {
    res.json({ alert: await reopenAdminAlert(String(req.params.id)) });
  }),
);
