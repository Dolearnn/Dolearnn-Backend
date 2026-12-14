import { AccountStatus, PlanProduct, PlanPurchaseStatus, Role } from '@prisma/client';
import { env } from '../../config/env';
import { prisma } from '../../lib/prisma';
import { AuditCategory, recordActivity } from '../audit/audit.service';
import { lagosDay } from '../quiz/quiz.service';
import { unsubscribeLink } from '../reminders/reminders.service';
import { subscriptionOf } from './billing.service';
import { getRules } from './plans';
import { emailsAllowed, isQuietHour, sendNudge } from '../nudges/nudges';

/*
 * Pro never renews by itself. Before it runs out the learner hears from us
 * three times (5 days before, the day before, on the day), each with a link
 * that opens the Plan page on the plan they had. When the grace days are over
 * they get one last note saying they are on Free now.
 * A learner who only ever had free days from an invite gets one message, the
 * day before they end.
 *   - In-app always; email too when reminder emails are on and the learner
 *     has not turned them off.
 *   - The notification is the record of what was sent, so each message goes
 *     once per ending, even across restarts.
 */
const DAY_MS = 24 * 60 * 60 * 1000;
// Plans ending further out than this get nothing yet.
const LOOK_AHEAD_DAYS = 6;
// A note about a plan that ended long ago would only confuse.
const ENDED_NOTE_WITHIN_DAYS = 7;

export type RenewalStage = 'FIVE_DAYS' | 'ONE_DAY' | 'TODAY' | 'ENDED';

// FIVE_DAYS reads "ends in N days": a missed day can make N smaller than 5.
const TITLES: Record<RenewalStage, string> = {
  FIVE_DAYS: 'Your Pro plan ends in ',
  ONE_DAY: 'Your Pro plan ends tomorrow',
  TODAY: 'Your Pro plan ends today',
  ENDED: 'You are on the Free plan now',
};

// The message for learners who never paid: free days from an invite, or a school's code.
const FREE_DAYS_KIND = 'free_days_ending';
const FREE_DAYS_TITLE = 'Your free days of Pro end tomorrow';
// Their school paid for a code, so to them it was not free.
const CODE_DAYS_TITLE = 'Your Pro from your school ends tomorrow';

const PLAN_CODES: Record<string, string> = {
  PRO_MONTH: 'pro_monthly',
  PRO_3M: 'pro_3m',
};

function daysBetween(earlier: string, later: string) {
  return Math.round((Date.parse(`${later}T00:00:00Z`) - Date.parse(`${earlier}T00:00:00Z`)) / DAY_MS);
}

/**
 * Which message is due today, counting in Nigerian calendar days. A server
 * that slept through a day sends the most recent message it missed, never
 * an older one.
 */
export function renewalStage(input: { now: Date; proUntil: Date; graceUntil: Date | null; status: string }): RenewalStage | null {
  const { now, proUntil, graceUntil, status } = input;
  if (status === 'ACTIVE' || status === 'GRACE') {
    const daysLeft = daysBetween(lagosDay(now), lagosDay(proUntil));
    if (daysLeft < 0) return null;
    if (daysLeft === 0) return 'TODAY';
    if (daysLeft === 1) return 'ONE_DAY';
    if (daysLeft <= 5) return 'FIVE_DAYS';
    return null;
  }
  if (status === 'EXPIRED' && graceUntil && now >= graceUntil) {
    return now.getTime() - graceUntil.getTime() <= ENDED_NOTE_WITHIN_DAYS * DAY_MS ? 'ENDED' : null;
  }
  return null;
}

/** When the messages for this ending began: anything sent since belongs to it. */
function cycleStart(stage: RenewalStage, proUntil: Date) {
  return stage === 'ENDED' ? proUntil : new Date(proUntil.getTime() - (LOOK_AHEAD_DAYS + 1) * DAY_MS);
}

const STAGE_ORDER: RenewalStage[] = ['FIVE_DAYS', 'ONE_DAY', 'TODAY', 'ENDED'];

function titleFilter(stage: RenewalStage) {
  return stage === 'FIVE_DAYS' ? { startsWith: TITLES.FIVE_DAYS } : { equals: TITLES[stage] };
}

export function renewalMessage(
  stage: RenewalStage,
  input: { productName: string; price: number | null; graceDays: number; daysLeft?: number },
) {
  const price = input.price ? ` for ₦${input.price.toLocaleString('en-NG')}` : '';
  const body =
    stage === 'ENDED'
      ? `Your Pro time is over and nothing was charged. Renew ${input.productName}${price} whenever you are ready to get unlimited practice back.`
      : `Pro does not renew by itself. Renew ${input.productName}${price} to keep unlimited practice.${
          stage === 'TODAY' && input.graceDays > 0 ? ` You keep Pro for ${input.graceDays} more days after today, then move to Free.` : ''
        }`;
  const title = stage === 'FIVE_DAYS' ? `${TITLES.FIVE_DAYS}${input.daysLeft ?? 5} days` : TITLES[stage];
  return { title, body, cta: stage === 'ENDED' ? 'Get Pro again' : 'Renew Pro' };
}

/** For someone who has never paid: what they keep, and what it costs to carry on. */
function freeDaysMessage(input: { productName: string; price: number | null; fromCode: boolean }) {
  const price = input.price ? ` for ₦${input.price.toLocaleString('en-NG')}` : '';
  return {
    title: input.fromCode ? CODE_DAYS_TITLE : FREE_DAYS_TITLE,
    body: `Keep unlimited practice and live classes with ${input.productName}${price}. If you do nothing you move to Free, and your scores stay.`,
    cta: 'Keep Pro',
  };
}

function escapeHtml(value: string) {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function buildRenewalEmail(
  user: { id: string; email: string; name: string },
  message: { title: string; body: string; cta: string },
  link: string,
) {
  const firstName = user.name.trim().split(/\s+/)[0] || 'there';
  const stopLink = unsubscribeLink(user.id);
  return {
    to: user.email,
    subject: message.title,
    text: [`Hi ${firstName},`, '', `${message.title}.`, message.body, '', `${message.cta}: ${link}`, '', `Stop these reminders: ${stopLink}`].join('\n'),
    html: `<div style="background:#f4f8fb;padding:24px 12px;font-family:Arial,Helvetica,sans-serif;color:#1f2937">
  <div style="max-width:480px;margin:0 auto;background:#ffffff;border-radius:16px;padding:28px">
    <p style="margin:0 0 20px;font-size:20px;font-weight:700;color:#044272">DoLearnn</p>
    <p style="margin:0 0 8px;font-size:16px">Hi ${escapeHtml(firstName)},</p>
    <h1 style="margin:0 0 12px;font-size:22px;line-height:1.3;color:#022a49">${escapeHtml(message.title)}</h1>
    <p style="margin:0 0 24px;font-size:16px;line-height:1.6">${escapeHtml(message.body)}</p>
    <a href="${link}" style="display:inline-block;background:#044272;color:#ffffff;text-decoration:none;font-weight:700;padding:13px 24px;border-radius:999px">${escapeHtml(message.cta)}</a>
  </div>
  <p style="max-width:480px;margin:16px auto 0;font-size:12px;line-height:1.6;color:#6b7280;text-align:center">
    You get this because you have a Pro plan on DoLearnn. <a href="${stopLink}" style="color:#6b7280">Stop these reminders</a>
  </p>
</div>`,
  };
}

/**
 * Sends whatever renewal message is due today. With `dryRun` it only returns
 * who would get one: nothing is sent or recorded.
 */
export async function sendRenewalReminders({ now = new Date(), dryRun = false } = {}) {
  if (isQuietHour(now)) return { considered: 0, sent: 0, planned: [] };
  const rules = await getRules();
  const from = new Date(now.getTime() - (rules.graceDays + ENDED_NOTE_WITHIN_DAYS + 1) * DAY_MS);
  const to = new Date(now.getTime() + LOOK_AHEAD_DAYS * DAY_MS);

  const ending = { gte: from, lte: to };
  const users = await prisma.user.findMany({
    where: {
      status: AccountStatus.ACTIVE,
      role: { in: [Role.STUDENT, Role.PARENT] },
      OR: [
        { planPurchases: { some: { status: PlanPurchaseStatus.PAID, refundedAt: null, endsAt: ending } } },
        { proBonuses: { some: { cancelledAt: null, endsAt: ending } } },
      ],
    },
    select: {
      id: true,
      role: true,
      email: true,
      name: true,
      emailRemindersOff: true,
      planPurchases: {
        where: { status: PlanPurchaseStatus.PAID },
        select: { product: true, startsAt: true, endsAt: true, paidAt: true, refundedAt: true },
      },
      proBonuses: { where: { cancelledAt: null }, select: { startsAt: true, endsAt: true, cancelledAt: true, source: true } },
    },
  });
  if (users.length === 0) return { considered: 0, sent: 0, planned: [] };
  const plans = await prisma.plan.findMany({ select: { product: true, name: true, price: true, active: true } });
  const frontend = env.FRONTEND_URL.replace(/\/$/, '');

  const planned: Array<{ email: string; stage: RenewalStage | 'FREE_DAYS'; byEmail: boolean }> = [];
  let sent = 0;

  for (const user of users) {
    const purchases = user.planPurchases;
    const sub = subscriptionOf(purchases, rules.graceDays, now, user.proBonuses);
    const latestEnd = (rows: Array<{ endsAt: Date | null }>) =>
      rows.reduce<Date | null>((latest, { endsAt }) => (endsAt && (!latest || endsAt > latest) ? endsAt : latest), null);
    const paidEnd = latestEnd(purchases.filter((purchase) => !purchase.refundedAt));
    const freeEnd = latestEnd(user.proBonuses);
    // An expired plan has no proUntil; use the end of the last time they had.
    const proUntil = sub.proUntil ?? latestEnd([{ endsAt: paidEnd }, { endsAt: freeEnd }]);
    if (!proUntil) continue;
    // Pro that ends with free days stops there: grace is only for paid time.
    const graceDays = freeEnd && freeEnd >= proUntil ? 0 : rules.graceDays;
    const graceUntil = sub.graceUntil ?? new Date(proUntil.getTime() + graceDays * DAY_MS);

    const stage = renewalStage({ now, proUntil, graceUntil, status: sub.status });
    if (!stage) continue;
    const neverPaid = !paidEnd;
    if (neverPaid && stage !== 'ONE_DAY') continue;
    const stages = STAGE_ORDER.slice(STAGE_ORDER.indexOf(stage));

    // Skip if this message, or a later one, already went out for this ending.
    const already = await prisma.notification.count({
      where: {
        userId: user.id,
        OR: neverPaid ? [{ title: { in: [FREE_DAYS_TITLE, CODE_DAYS_TITLE] } }] : stages.map((later) => ({ title: titleFilter(later) })),
        createdAt: { gte: cycleStart(stage, proUntil) },
      },
    });
    // An admin may have changed the title, so the kind is checked as well.
    const alreadyByKind = await prisma.nudge.count({
      where: {
        userId: user.id,
        kind: { in: neverPaid ? [FREE_DAYS_KIND] : stages.map((later) => `renewal_${later.toLowerCase()}`) },
        sentAt: { gte: cycleStart(stage, proUntil) },
      },
    });
    if (already + alreadyByKind > 0) continue;

    const lastProduct =
      sub.product ??
      purchases.find((purchase) => purchase.endsAt && purchase.endsAt.getTime() === paidEnd?.getTime())?.product ??
      PlanProduct.PRO_MONTH;
    const plan = plans.find((row) => row.product === lastProduct && row.active) ?? plans.find((row) => row.product === PlanProduct.PRO_MONTH);
    const code = PLAN_CODES[plan?.product ?? PlanProduct.PRO_MONTH] ?? 'pro_monthly';
    const path = `/student/plan?plan=${code}`;
    const daysLeft = daysBetween(lagosDay(now), lagosDay(proUntil));
    const offer = { productName: plan?.name ?? 'Pro', price: plan?.price ?? null };
    const message = neverPaid ? freeDaysMessage({ ...offer, fromCode: user.proBonuses.some((bonus) => bonus.source === 'CODE' && bonus.endsAt.getTime() === proUntil.getTime()) }) : renewalMessage(stage, { ...offer, graceDays, daysLeft });
    const byEmail = emailsAllowed(user);
    planned.push({ email: user.email, stage: neverPaid ? 'FREE_DAYS' : stage, byEmail });
    if (dryRun) continue;

    // Its notification is stamped with `now`, so the "already sent" check above holds for any clock.
    const { sent: went, emailed } = await sendNudge(
      user,
      {
        kind: neverPaid ? FREE_DAYS_KIND : `renewal_${stage.toLowerCase()}`,
        ...message,
        path,
        email: buildRenewalEmail(user, message, `${frontend}${path}`),
        spacing: false,
        vars: {
          plan: plan?.name ?? 'Pro',
          days: `${daysLeft} ${daysLeft === 1 ? 'day' : 'days'}`,
          ...(plan ? { price: `₦${plan.price.toLocaleString('en-NG')}` } : {}),
        },
      },
      now,
    );
    if (!went) continue;
    recordActivity({
      actor: null,
      action: 'PLAN_RENEWAL_REMINDER_SENT',
      entityType: 'USER',
      entityId: user.id,
      category: AuditCategory.PAYMENTS,
      summary: `${message.title}: told ${user.name} (${emailed ? 'in-app and email' : 'in-app only'})`,
      metadata: { stage: neverPaid ? 'FREE_DAYS' : stage, proUntil: proUntil.toISOString(), emailed },
    });
    sent += 1;
  }

  return { considered: users.length, sent, planned };
}
