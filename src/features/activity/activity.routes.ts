import { markClicked } from '../messages/results';
import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../lib/http';
import { requireAuth } from '../../middleware/auth';
import { clientIp } from '../../lib/client-ip';
import { userAgent } from '../../middleware/activity-log';
import { rateLimit } from '../../middleware/rate-limit';
import { prisma } from '../../lib/prisma';
import { AuditAction, AuditCategory, AuditEntityType, recordActivity } from '../audit/audit.service';
import { ProductEvent, eventAction, trackEvent } from '../metrics/events';

/*
 * The frontend reports each page a signed-in user opens, so the admin activity
 * log shows where people go, not only what they change.
 */
export const activityRoutes = Router();

const pageViewSchema = z.object({
  // A path inside the app, e.g. "/student/practice". Query strings are dropped.
  path: z
    .string()
    .trim()
    .min(1)
    .max(300)
    .regex(/^\/[^\s]*$/, 'Must be an app path'),
  title: z.string().trim().max(120).optional(),
});

// The same user opening the same page again within this window is one visit
// (re-renders, tab refocus, React strict mode).
const REPEAT_WINDOW_MS = 30_000;
const lastView = new Map<string, { path: string; at: number }>();
setInterval(() => {
  const cutoff = Date.now() - REPEAT_WINDOW_MS;
  for (const [key, view] of lastView) if (view.at < cutoff) lastView.delete(key);
}, 60_000).unref();

activityRoutes.post(
  '/page-view',
  requireAuth,
  rateLimit({
    keyPrefix: 'page-view',
    windowMs: 60 * 1000,
    max: 60,
    message: 'Too many page views.',
    keyGenerator: (req) => req.user?.id ?? 'anonymous',
  }),
  asyncHandler(async (req, res) => {
    const input = pageViewSchema.parse(req.body);
    const user = req.user!;
    const path = input.path.split('?')[0].split('#')[0];

    const previous = lastView.get(user.id);
    const now = Date.now();
    if (!previous || previous.path !== path || now - previous.at > REPEAT_WINDOW_MS) {
      lastView.set(user.id, { path, at: now });
      recordActivity({
        actor: user,
        action: AuditAction.PAGE_VIEWED,
        entityType: AuditEntityType.PAGE,
        entityId: path,
        category: AuditCategory.NAVIGATION,
        summary: `Opened ${input.title ? `${input.title} (${path})` : path}`,
        metadata: { path },
        ipAddress: clientIp(req),
        userAgent: userAgent(req),
      });
    }

    res.status(204).send();
  }),
);

/*
 * Product events that happen in the browser: seeing an upgrade prompt,
 * sharing, and opening a message. Everything else is recorded by the service
 * that does the action (src/features/metrics/events.ts).
 */
const clientEventSchema = z.discriminatedUnion('event', [
  z.object({
    event: z.literal(ProductEvent.UPGRADE_VIEWED),
    // Which prompt: plan_page, limit_sheet, class_teaser, ...
    where: z.string().trim().regex(/^[a-z0-9_]{2,40}$/),
    plan: z.string().trim().max(40).optional(),
  }),
  z.object({
    event: z.literal(ProductEvent.SHARE_SENT),
    // What was shared (daily_result, arena_invite, ...) and how (whatsapp, copy_link, native).
    what: z.string().trim().regex(/^[a-z0-9_]{2,40}$/),
    channel: z.string().trim().regex(/^[a-z0-9_]{2,30}$/),
  }),
  z.object({
    event: z.literal(ProductEvent.MESSAGE_ACTED),
    notificationId: z.string().trim().min(5).max(60),
  }),
]);

// An upgrade prompt seen again by the same learner within this window is one view.
const UPGRADE_REPEAT_MS = 30 * 60 * 1000;
const lastUpgradeView = new Map<string, number>();
setInterval(() => {
  const cutoff = Date.now() - UPGRADE_REPEAT_MS;
  for (const [key, at] of lastUpgradeView) if (at < cutoff) lastUpgradeView.delete(key);
}, 10 * 60_000).unref();

activityRoutes.post(
  '/event',
  requireAuth,
  rateLimit({
    keyPrefix: 'client-event',
    windowMs: 60 * 1000,
    max: 30,
    message: 'Too many events.',
    keyGenerator: (req) => req.user?.id ?? 'anonymous',
  }),
  asyncHandler(async (req, res) => {
    const input = clientEventSchema.parse(req.body);
    const user = req.user!;

    if (input.event === ProductEvent.UPGRADE_VIEWED) {
      const key = `${user.id}:${input.where}`;
      const previous = lastUpgradeView.get(key);
      if (!previous || Date.now() - previous > UPGRADE_REPEAT_MS) {
        lastUpgradeView.set(key, Date.now());
        trackEvent({
          user,
          event: input.event,
          summary: `Saw the upgrade offer (${input.where.replace(/_/g, ' ')})`,
          metadata: { where: input.where, plan: input.plan ?? null },
        });
      }
    } else if (input.event === ProductEvent.SHARE_SENT) {
      trackEvent({
        user,
        event: input.event,
        summary: `Shared ${input.what.replace(/_/g, ' ')} by ${input.channel.replace(/_/g, ' ')}`,
        metadata: { what: input.what, channel: input.channel },
      });
    } else {
      await markClicked({ notificationId: input.notificationId, userId: user.id });
      // Only the learner's own messages, and each one counts once.
      const notification = await prisma.notification.findFirst({
        where: { id: input.notificationId, userId: user.id },
        select: { id: true, title: true, link: true },
      });
      const already =
        notification &&
        (await prisma.auditLog.count({
          where: { action: eventAction(ProductEvent.MESSAGE_ACTED), entityId: notification.id },
        }));
      if (notification && !already) {
        trackEvent({
          user,
          event: input.event,
          entityType: 'NOTIFICATION',
          entityId: notification.id,
          summary: `Opened “${notification.title}”`,
          metadata: { title: notification.title, link: notification.link },
        });
      }
    }

    res.status(204).send();
  }),
);
