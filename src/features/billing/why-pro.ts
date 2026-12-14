import type { Role } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { ProductEvent, trackEvent } from '../metrics/events';

/*
 * The "Why Pro" screen. A free learner sees it at four moments, once each:
 * after an average result, at the free limit, after a 5-day streak, and in the
 * last 30 days before the exam. The website knows when a moment has come; what
 * is kept here is which ones this learner has already had, on any device.
 */
export const WHY_PRO_MOMENTS = ['average_result', 'free_limit', 'streak', 'exam_near'] as const;
export type WhyProMoment = (typeof WHY_PRO_MOMENTS)[number];

/** Where a learner can go from the screen. */
export const WHY_PRO_CLICKS = ['plans', 'free_class'] as const;
export type WhyProClick = (typeof WHY_PRO_CLICKS)[number];

const WORDS: Record<WhyProMoment, string> = {
  average_result: 'after an average result',
  free_limit: 'at the free limit',
  streak: 'after a 5-day streak',
  exam_near: 'in the last 30 days before the exam',
};
const CLICKED: Record<WhyProClick, string> = { plans: 'the Pro plans', free_class: 'the free class' };

/** The moments already shown, and when the last one was. */
export async function whyProSeen(userId: string) {
  try {
    const rows = await prisma.whyProMoment.findMany({ where: { userId }, orderBy: { shownAt: 'desc' }, select: { moment: true, shownAt: true } });
    return { seen: rows.map((row) => row.moment), lastShownAt: rows[0]?.shownAt ?? null };
  } catch (error) {
    // The Plan page must not fail for this: better not to show it at all.
    console.error('Could not read the Why Pro moments:', (error as Error).message);
    return { seen: [...WHY_PRO_MOMENTS] as string[], lastShownAt: null };
  }
}

/** Records the first showing. Two devices at once still count as one. */
export async function markWhyProShown(user: { id: string; role: Role }, moment: WhyProMoment) {
  const { count } = await prisma.whyProMoment.createMany({ data: [{ userId: user.id, moment }], skipDuplicates: true });
  if (count === 0) return;
  trackEvent({
    user,
    event: ProductEvent.UPGRADE_VIEWED,
    summary: `Saw “Why Pro” ${WORDS[moment]}`,
    metadata: { where: `why_pro_${moment}` },
  });
}

/** Records the first press on one of its buttons. */
export async function markWhyProClicked(user: { id: string; role: Role }, moment: WhyProMoment, clicked: WhyProClick) {
  const { count } = await prisma.whyProMoment.updateMany({
    where: { userId: user.id, moment, clickedAt: null },
    data: { clickedAt: new Date(), clicked },
  });
  if (count === 0) return;
  trackEvent({
    user,
    event: ProductEvent.UPGRADE_CLICKED,
    summary: `Opened ${CLICKED[clicked]} from “Why Pro” ${WORDS[moment]}`,
    metadata: { where: `why_pro_${moment}`, clicked },
  });
}
