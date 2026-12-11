import { LeadSource } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { createTtlCache } from '../../lib/ttl-cache';
import { createAdminNotifications } from '../notifications/notification.service';
import type {
  CreateNewsletterLeadInput,
  CreateWaitlistEntryInput,
} from './public.schemas';

async function upsertLead(params: {
  source: LeadSource;
  email: string;
  fullName?: string;
  phone?: string;
  userType?: string;
}) {
  const email = params.email.trim().toLowerCase();
  const fullName = params.fullName?.trim() || undefined;
  const phone = params.phone?.trim() || undefined;
  const userType = params.userType?.trim() || undefined;
  const existing = await prisma.lead.findUnique({
    where: {
      source_email: {
        source: params.source,
        email,
      },
    },
  });

  const lead = existing
    ? await prisma.lead.update({
        where: { id: existing.id },
        data: {
          fullName: fullName ?? existing.fullName,
          phone: phone ?? existing.phone,
          userType: userType ?? existing.userType,
          submissionCount: { increment: 1 },
          lastSubmittedAt: new Date(),
        },
      })
    : await prisma.lead.create({
        data: {
          source: params.source,
          fullName,
          email,
          phone,
          userType,
        },
      });

  return { lead, isRepeat: !!existing };
}

export async function createWaitlistEntry(input: CreateWaitlistEntryInput) {
  const { lead, isRepeat } = await upsertLead({
    source: LeadSource.WAITLIST,
    fullName: input.fullName,
    email: input.email,
    phone: input.phone,
    userType: input.userType,
  });

  await createAdminNotifications({
    title: isRepeat ? 'Waitlist entry updated' : 'New waitlist entry',
    body: `${lead.fullName?.trim() || 'A lead'} ${isRepeat ? 'updated their waitlist details' : 'joined the waitlist'}. User type: ${lead.userType || 'not provided'}. Email: ${lead.email}. WhatsApp: ${lead.phone || 'not provided'}. Total submissions: ${lead.submissionCount}.`,
  });

  return { ok: true, leadId: lead.id };
}

export async function createNewsletterLead(input: CreateNewsletterLeadInput) {
  const { lead, isRepeat } = await upsertLead({
    source: LeadSource.NEWSLETTER,
    email: input.email,
  });

  await createAdminNotifications({
    title: isRepeat ? 'Newsletter subscription refreshed' : 'New newsletter subscriber',
    body: `${lead.email} ${isRepeat ? 'submitted the newsletter form again' : 'subscribed from the landing page updates form'}. Total submissions: ${lead.submissionCount}.`,
  });

  return { ok: true, leadId: lead.id };
}

const statsCache = createTtlCache<{ questions: number }>(60 * 60 * 1000, 1);

/**
 * Figures for the public site. `questions` counts published questions by
 * wording, so a question stored once per exam (JAMB, WAEC, NECO) counts once:
 * the number a learner would actually meet.
 */
export function getPublicStats() {
  return statsCache.get('stats', async () => {
    const rows = await prisma.$queryRaw<{ count: bigint }[]>`
      SELECT COUNT(DISTINCT lower(regexp_replace(btrim("text"), '\\s+', ' ', 'g'))) AS count
      FROM "Question" WHERE "status" = 'PUBLISHED'
    `;
    return { questions: Number(rows[0]?.count ?? 0) };
  });
}
