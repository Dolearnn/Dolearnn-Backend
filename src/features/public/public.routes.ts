import { z } from 'zod';
import { turnOffRemindersWithLink } from '../reminders/reminders.service';
import { Router } from 'express';
import { INVITE_DAYS } from '../billing/pro-bonus';
import { inviterId } from '../invites/invites.service';
import { markClicked } from '../messages/results';
import { getPublicReport, setReportsFromLink } from '../week/parent-report';
import { AppError, asyncHandler } from '../../lib/http';
import { prisma } from '../../lib/prisma';
import { rateLimit } from '../../middleware/rate-limit';
import {
  createNewsletterLeadSchema,
  createWaitlistEntrySchema,
} from './public.schemas';
import {
  createNewsletterLead,
  createWaitlistEntry,
  getPublicStats,
} from './public.service';

const turnOffRemindersSchema = z.object({
  userId: z.string().trim().min(1).max(64),
  code: z.string().trim().min(1).max(128),
});

export const publicRoutes = Router();

// Live figures for the homepage. Cached on the server for an hour.
publicRoutes.get(
  '/stats',
  asyncHandler(async (_req, res) => {
    res.set('Cache-Control', 'public, max-age=600');
    res.json(await getPublicStats());
  }),
);

// Whether an invite link still works, for the note on the sign-up page. Says nothing about whose it is.
publicRoutes.get(
  '/invites/:code',
  rateLimit({
    keyPrefix: 'public-invite',
    windowMs: 15 * 60 * 1000,
    max: 60,
    message: 'Too many requests. Please try again later.',
  }),
  asyncHandler(async (req, res) => {
    const code = String(req.params.code).trim().toUpperCase();
    const inviter = await inviterId(code);
    // An ambassador sees their friends' first names and who paid, so the friend is told before signing up.
    const ambassador = inviter ? (await prisma.ambassador.count({ where: { userId: inviter, endedAt: null } })) > 0 : false;
    res.json({ valid: inviter !== null, days: INVITE_DAYS, ambassador });
  }),
);

publicRoutes.post(
  '/waitlist',
  rateLimit({
    keyPrefix: 'public-waitlist',
    windowMs: 15 * 60 * 1000,
    max: 10,
    message: 'Too many waitlist submissions. Please try again later.',
  }),
  asyncHandler(async (req, res) => {
    const input = createWaitlistEntrySchema.parse(req.body);
    const result = await createWaitlistEntry(input);
    res.status(201).json(result);
  }),
);

publicRoutes.post(
  '/reminders/off',
  rateLimit({
    keyPrefix: 'public-reminders-off',
    windowMs: 15 * 60 * 1000,
    max: 20,
    message: 'Too many requests. Please try again later.',
  }),
  asyncHandler(async (req, res) => {
    const { userId, code } = turnOffRemindersSchema.parse(req.body);
    await turnOffRemindersWithLink(userId, code);
    res.json({ ok: true });
  }),
);

// A message's button was tapped in an email or WhatsApp. No sign-in: the tap
// counts even if the learner has to log in first.
publicRoutes.post(
  '/messages/:id/click',
  rateLimit({ keyPrefix: 'public-message-click', windowMs: 60 * 1000, max: 30, message: 'Too many requests.' }),
  asyncHandler(async (req, res) => {
    await markClicked({ id: z.string().uuid().parse(req.params.id) });
    res.status(204).send();
  }),
);

// The weekly report a parent opens from WhatsApp. The random id in the link is
// what lets them in.
const reportLimit = rateLimit({ keyPrefix: 'public-parent-report', windowMs: 60 * 1000, max: 30, message: 'Too many requests. Please try again in a minute.' });
const reportId = (value: unknown) => {
  const id = z.string().uuid().safeParse(value);
  if (!id.success) throw new AppError(404, 'This report is no longer available.');
  return id.data;
};

publicRoutes.get(
  '/parent-report/:id',
  reportLimit,
  asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    res.json({ report: await getPublicReport(reportId(req.params.id)) });
  }),
);

publicRoutes.post(
  '/parent-report/:id/sunday',
  reportLimit,
  asyncHandler(async (req, res) => {
    const { on } = z.object({ on: z.boolean() }).parse(req.body);
    res.json(await setReportsFromLink(reportId(req.params.id), on));
  }),
);

publicRoutes.post(
  '/newsletter',
  rateLimit({
    keyPrefix: 'public-newsletter',
    windowMs: 15 * 60 * 1000,
    max: 10,
    message: 'Too many newsletter submissions. Please try again later.',
  }),
  asyncHandler(async (req, res) => {
    const input = createNewsletterLeadSchema.parse(req.body);
    const result = await createNewsletterLead(input);
    res.status(201).json(result);
  }),
);
