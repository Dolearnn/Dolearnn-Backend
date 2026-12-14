import { Router } from 'express';
import { AppError, asyncHandler } from '../../lib/http';
import { rateLimit } from '../../middleware/rate-limit';
import { phoneAlertsOn, sendPhoneAlert } from './phone-alert';
import { trafficOver } from './traffic';
import { currentTroubles, databaseWorks, siteHistory } from './uptime.service';

export const healthRoutes = Router();

// Render's own check: only whether the server runs, so a database problem does not make it restart.
healthRoutes.get('/', (_req, res) => {
  res.json({
    ok: true,
    service: 'dolearn-backend',
  });
});

// Asked every minute from outside: can a student use the site?
healthRoutes.get(
  '/ready',
  asyncHandler(async (_req, res) => {
    const database = await databaseWorks();
    res.set('Cache-Control', 'no-store');
    res.status(database ? 200 : 503).json({ ok: database, database, troubles: currentTroubles() });
  }),
);

// For the public status page. No numbers about visitors.
healthRoutes.get(
  '/history',
  asyncHandler(async (_req, res) => {
    res.set('Cache-Control', 'public, max-age=60');
    res.json(await siteHistory());
  }),
);

/** Admin only (mounted under /api/admin/site-health). */
export const siteHealthAdminRoutes = Router();

siteHealthAdminRoutes.get(
  '/',
  asyncHandler(async (_req, res) => {
    res.json({
      health: { alertsOn: phoneAlertsOn(), lastHour: trafficOver(60), troubles: currentTroubles(), history: await siteHistory() },
    });
  }),
);

siteHealthAdminRoutes.post(
  '/test-alert',
  rateLimit({
    keyPrefix: 'test-alert',
    windowMs: 10 * 60 * 1000,
    max: 5,
    message: (wait) => `That is enough tests for now. Try again in ${wait}.`,
    keyGenerator: (req) => req.user!.id,
  }),
  asyncHandler(async (_req, res) => {
    if (!phoneAlertsOn()) throw new AppError(409, 'Phone alerts are not set up on the server yet.');
    const sent = await sendPhoneAlert({ title: 'Test alert from DoLearnn', message: 'Phone alerts are working.', urgent: true, tag: 'bell' });
    if (!sent) throw new AppError(502, 'The alert service did not accept the message. Check the topic and token on Render.');
    res.status(204).end();
  }),
);
