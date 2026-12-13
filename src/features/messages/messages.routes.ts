import { Router } from 'express';
import { z } from 'zod';
import { AppError, asyncHandler } from '../../lib/http';
import { prisma } from '../../lib/prisma';
import { searchStudents } from './audience';
import { listParentReports, markParentReportSent } from '../week/parent-report';
import { listAutoMessages, saveAutoMessage, testAutoMessage } from './auto';
import {
  cancelBroadcast,
  createBroadcast,
  draftSchema,
  getBroadcast,
  listBroadcasts,
  markWhatsappSent,
  messageOptions,
  previewBroadcast,
  testBroadcast,
} from './broadcast';

/** Admin only (mounted under /api/admin/messages). */
export const messageAdminRoutes = Router();

const wordingSchema = z.object({
  title: z.string().trim().min(1).max(80),
  body: z.string().trim().min(1).max(500),
  cta: z.string().trim().min(1).max(24),
});

async function adminOf(userId: string) {
  const admin = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, email: true, name: true } });
  if (!admin) throw new AppError(401, 'User no longer exists');
  return admin;
}

messageAdminRoutes.get(
  '/options',
  asyncHandler(async (_req, res) => {
    res.json(await messageOptions());
  }),
);

messageAdminRoutes.get(
  '/students',
  asyncHandler(async (req, res) => {
    const { q } = z.object({ q: z.string().trim().min(2).max(80) }).parse(req.query);
    res.json({ students: await searchStudents(q) });
  }),
);

messageAdminRoutes.get(
  '/auto',
  asyncHandler(async (_req, res) => {
    res.json(await listAutoMessages());
  }),
);

messageAdminRoutes.put(
  '/auto/:kind',
  asyncHandler(async (req, res) => {
    const input = z.object({ enabled: z.boolean().optional(), wording: wordingSchema.nullable().optional() }).parse(req.body);
    res.json({ message: await saveAutoMessage(req.user!.id, String(req.params.kind), input) });
  }),
);

messageAdminRoutes.post(
  '/auto/:kind/test',
  asyncHandler(async (req, res) => {
    res.json(await testAutoMessage(await adminOf(req.user!.id), String(req.params.kind), wordingSchema.parse(req.body)));
  }),
);

messageAdminRoutes.get(
  '/parents',
  asyncHandler(async (_req, res) => {
    res.json(await listParentReports());
  }),
);

messageAdminRoutes.post(
  '/parents/:id/whatsapp',
  asyncHandler(async (req, res) => {
    res.json({ person: await markParentReportSent(String(req.params.id)) });
  }),
);

messageAdminRoutes.post(
  '/preview',
  asyncHandler(async (req, res) => {
    res.json({ preview: await previewBroadcast(draftSchema.extend({ sendAt: z.coerce.date().nullish() }).parse(req.body)) });
  }),
);

messageAdminRoutes.post(
  '/test',
  asyncHandler(async (req, res) => {
    res.json(await testBroadcast(await adminOf(req.user!.id), draftSchema.parse(req.body)));
  }),
);

messageAdminRoutes.get(
  '/',
  asyncHandler(async (_req, res) => {
    res.json({ messages: await listBroadcasts() });
  }),
);

messageAdminRoutes.post(
  '/',
  asyncHandler(async (req, res) => {
    const input = draftSchema
      .extend({ sendAt: z.coerce.date().nullish(), confirmLargeGroup: z.boolean().optional() })
      .parse(req.body);
    res.status(201).json({ message: await createBroadcast(req.user!.id, input) });
  }),
);

messageAdminRoutes.get(
  '/:id',
  asyncHandler(async (req, res) => {
    res.json({ message: await getBroadcast(String(req.params.id)) });
  }),
);

messageAdminRoutes.post(
  '/:id/cancel',
  asyncHandler(async (req, res) => {
    res.json({ message: await cancelBroadcast(String(req.params.id)) });
  }),
);

messageAdminRoutes.post(
  '/:id/people/:sendId/whatsapp',
  asyncHandler(async (req, res) => {
    res.json({ person: await markWhatsappSent(String(req.params.id), String(req.params.sendId)) });
  }),
);
