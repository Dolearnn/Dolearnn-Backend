import { Router } from 'express';
import { z } from 'zod';
import { AppError, asyncHandler } from '../../lib/http';
import { prisma } from '../../lib/prisma';
import { AuditCategory, recordActivity } from '../audit/audit.service';
import { PERIOD_KINDS, clearMetricsCache, getMetricsReport } from './metrics.service';

/** Admin only (mounted under /api/admin/metrics). */
export const metricsAdminRoutes = Router();

// Every shared number for this week (or month) so far and the same span before.
metricsAdminRoutes.get(
  '/',
  asyncHandler(async (req, res) => {
    const { period } = z.object({ period: z.enum(PERIOD_KINDS).default('week') }).parse(req.query);
    res.json({ metrics: await getMetricsReport(period) });
  }),
);

// Test accounts are left out of every number. example.com addresses are
// always test accounts; staff mark their own test learners here.
metricsAdminRoutes.get(
  '/test-accounts',
  asyncHandler(async (_req, res) => {
    const accounts = await prisma.user.findMany({
      where: { isTest: true },
      orderBy: { createdAt: 'desc' },
      take: 200,
      select: { id: true, name: true, email: true, role: true, createdAt: true },
    });
    res.json({ accounts });
  }),
);

metricsAdminRoutes.put(
  '/test-accounts',
  asyncHandler(async (req, res) => {
    const input = z.object({ email: z.string().trim().email(), isTest: z.boolean() }).parse(req.body);
    const user = await prisma.user.findFirst({
      where: { email: { equals: input.email, mode: 'insensitive' } },
      select: { id: true, name: true, email: true },
    });
    if (!user) throw new AppError(404, 'No account uses that email.');
    if (!input.isTest && /@example\.com$/i.test(user.email)) {
      throw new AppError(400, 'example.com addresses are always test accounts.');
    }
    const updated = await prisma.user.update({
      where: { id: user.id },
      data: { isTest: input.isTest },
      select: { id: true, name: true, email: true, role: true, createdAt: true, isTest: true },
    });
    clearMetricsCache();
    recordActivity({
      actor: req.user!,
      action: input.isTest ? 'TEST_ACCOUNT_MARKED' : 'TEST_ACCOUNT_UNMARKED',
      entityType: 'USER',
      entityId: user.id,
      category: AuditCategory.ADMIN,
      summary: input.isTest
        ? `Marked ${user.name} (${user.email}) as a test account`
        : `Counted ${user.name} (${user.email}) as a real learner again`,
    });
    res.json({ account: updated });
  }),
);
