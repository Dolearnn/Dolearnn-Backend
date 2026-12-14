import { AccountStatus, LeadSource, PlanPurchaseStatus, Role, type Prisma } from '@prisma/client';
import { env } from '../../config/env';
import { sendBulkEmail } from '../../lib/email';
import { AppError } from '../../lib/http';
import { prisma } from '../../lib/prisma';
import { learnerWhere } from '../metrics/learners';
import { lagosDay } from '../quiz/quiz.service';
import { findAdminAlerts, type FoundAlert } from './alerts.detect';

/*
 * The admin bell. Three levels:
 *   Act now  stays until it is handled or its reason goes away, and is emailed
 *            to the admins when it appears. One shared list: once one admin
 *            has handled an item it is gone for everyone.
 *   Today    what happened today, grouped by kind. Gone tomorrow.
 *   FYI      sign-ups, Daily players, newsletter and waitlist: one summary
 *            at 8 pm, never in the bell.
 */
const DAY_MS = 24 * 60 * 60 * 1000;
const REFRESH_EVERY_MS = 60 * 1000;
const SWEEP_EVERY_MS = 10 * 60 * 1000;
const SUMMARY_HOUR = 20;
const SUMMARIES_SHOWN = 7;

/** Things that happen once, reported by the code that sees them. The rest is found in alerts.detect.ts. */
const EVENTS = {
  PAYMENT_CHECK: { level: 'ACT_NOW' },
  REFUND_FAILED: { level: 'ACT_NOW' },
  OFF_PLATFORM: { level: 'ACT_NOW' },
  DISPUTE: { level: 'ACT_NOW' },
  BIG_DROP: { level: 'ACT_NOW' },
  LESSONS_PAUSED: { level: 'TODAY', one: '1 student paused lessons', many: 'students paused lessons' },
  LESSONS_RESUMED: { level: 'TODAY', one: '1 student restarted lessons', many: 'students restarted lessons' },
  CONSULTANT_APPLIED: { level: 'TODAY', one: '1 consultant application', many: 'consultant applications' },
  AMBASSADOR_REWARD: { level: 'TODAY', one: '1 ambassador earned airtime', many: 'ambassadors earned airtime' },
  ADMISSIONS_REQUEST: { level: 'TODAY', one: '1 admissions request', many: 'admissions requests' },
} as const;
export type AlertEvent = keyof typeof EVENTS;

/** Kinds that only go away when the work is done, so they have no "Mark handled". */
const DO_IT_KINDS = new Set(['QUESTION_REPORTED', 'CLASS_NO_LINK', 'LESSON_REQUEST', 'PARENT_REPORTS']);

// ---------------------------------------------------------------------------
// Keeping the list
// ---------------------------------------------------------------------------

/** Records something an admin should know. `key` makes a repeat of the same thing one item. */
export async function raiseAdminAlert(
  event: { kind: AlertEvent; key: string; title: string; body: string; link: string },
  client: Prisma.TransactionClient | typeof prisma = prisma,
) {
  const { level } = EVENTS[event.kind];
  const { count } = await client.adminAlert.createMany({ data: [{ ...event, level }], skipDuplicates: true });
  if (count > 0 && level === 'ACT_NOW') void emailAdmins([event]);
}

/** Adds what is newly true, drops what no longer is. A handled item is not raised again while its reason lasts. */
export async function refreshAdminAlerts(now = new Date()) {
  const eventKinds = Object.keys(EVENTS);
  const live = await prisma.adminAlert.findMany({
    where: { resolvedAt: null, level: 'ACT_NOW', kind: { notIn: eventKinds } },
    select: { id: true, key: true, title: true, body: true },
  });
  const found = await findAdminAlerts(now);
  const byKey = new Map(found.map((alert) => [alert.key, alert]));

  const gone = live.filter((alert) => !byKey.has(alert.key)).map((alert) => alert.id);
  if (gone.length > 0) await prisma.adminAlert.updateMany({ where: { id: { in: gone }, resolvedAt: null }, data: { resolvedAt: now } });
  for (const alert of live) {
    const latest = byKey.get(alert.key);
    if (latest && (latest.title !== alert.title || latest.body !== alert.body)) {
      await prisma.adminAlert.updateMany({ where: { id: alert.id }, data: { title: latest.title, body: latest.body } });
    }
  }

  const liveKeys = new Set(live.map((alert) => alert.key));
  // The index on live keys drops a second copy if two servers look at once.
  const raised = await prisma.adminAlert.createManyAndReturn({
    data: found
      .filter((alert) => alert.fresh && !liveKeys.has(alert.key))
      .map(({ key, kind, title, body, link }) => ({ key, kind, title, body, link, level: 'ACT_NOW', createdAt: now })),
    skipDuplicates: true,
    select: { title: true, body: true, link: true },
  });
  if (raised.length > 0) void emailAdmins(raised);
  return { raised: raised.length, resolved: gone.length };
}

let refreshedAt = 0;
let refreshing: Promise<unknown> | null = null;

async function refreshIfStale() {
  if (Date.now() - refreshedAt < REFRESH_EVERY_MS) return;
  refreshing ??= refreshAdminAlerts()
    .then(() => {
      refreshedAt = Date.now();
    })
    .finally(() => {
      refreshing = null;
    });
  await refreshing;
}

/** For the code that just changed something the list is built from. */
export function refreshAlertsSoon() {
  void refreshAdminAlerts().catch((error) => console.error('Admin alerts failed:', (error as Error).message));
}

const escapeHtml = (value: string) =>
  value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');

async function emailEveryAdmin(subject: string, lines: string[]) {
  const admins = await prisma.user.findMany({
    where: { role: Role.ADMIN, status: AccountStatus.ACTIVE },
    select: { email: true },
  });
  const link = `${env.FRONTEND_URL.replace(/\/+$/, '')}/admin/notifications`;
  await sendBulkEmail(
    admins.map(({ email }) => ({
      to: email,
      subject,
      text: [...lines, '', `Open DoLearnn: ${link}`].join('\n'),
      html: `${lines.map((line) => `<p>${escapeHtml(line)}</p>`).join('')}<p><a href="${link}">Open DoLearnn</a></p>`,
    })),
  );
}

async function emailAdmins(alerts: Array<Pick<FoundAlert, 'title' | 'body'>>) {
  const subject = alerts.length === 1 ? `Act now: ${alerts[0].title}` : `Act now: ${alerts.length} things need you`;
  await emailEveryAdmin(
    subject,
    alerts.map((alert) => `${alert.title}. ${alert.body}`),
  ).catch((error) => console.error('Could not email the admins:', (error as Error).message));
}

// ---------------------------------------------------------------------------
// Reading and handling
// ---------------------------------------------------------------------------

const startOfToday = (now: Date) => new Date(`${lagosDay(now)}T00:00:00+01:00`);
const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const names = (list: string[]) => (list.length <= 2 ? list.join(' and ') : `${list[0]}, ${list[1]} and ${list.length - 2} more`);

type TodayGroup = { kind: string; title: string; detail: string | null; link: string };

async function todayGroups(now: Date): Promise<TodayGroup[]> {
  const today = { gte: startOfToday(now), lte: now };
  const [payments, requests, flags, events] = await Promise.all([
    prisma.planPurchase.findMany({
      where: { status: PlanPurchaseStatus.PAID, paidAt: today, amount: { gt: 0 }, user: { isTest: false } },
      select: { amount: true },
    }),
    prisma.intake.findMany({
      where: { createdAt: today, student: { parent: { user: { isTest: false } } } },
      select: { student: { select: { fullName: true } } },
      orderBy: { createdAt: 'desc' },
    }),
    prisma.watchFlag.findMany({
      where: { clearedAt: null, handledAt: null, type: { not: 'LOCKED_OUT' }, user: { ...learnerWhere, status: AccountStatus.ACTIVE } },
      select: { type: true, raisedAt: true, userId: true, user: { select: { name: true } } },
    }),
    prisma.adminAlert.findMany({
      where: { level: 'TODAY', createdAt: today },
      orderBy: { createdAt: 'desc' },
      select: { kind: true, title: true, link: true },
    }),
  ]);

  const groups: TodayGroup[] = [];
  if (payments.length > 0) {
    const total = payments.reduce((sum, payment) => sum + payment.amount, 0);
    groups.push({
      kind: 'PAYMENTS',
      title: count(payments.length, 'new Pro payment', 'new Pro payments'),
      detail: `₦${total.toLocaleString('en-NG')} today`,
      link: '/admin/payments',
    });
  }
  if (requests.length > 0) {
    groups.push({
      kind: 'TUTOR_REQUESTS',
      title: count(requests.length, 'new tutor request', 'new tutor requests'),
      detail: names(requests.map((row) => row.student.fullName)),
      link: '/admin/intakes',
    });
  }
  const renewals = new Map(flags.filter((flag) => flag.type === 'PRO_ENDING').map((flag) => [flag.userId, flag.user.name]));
  if (renewals.size > 0) {
    groups.push({ kind: 'RENEWALS', title: count(renewals.size, 'renewal due', 'renewals due'), detail: names([...renewals.values()]), link: '/admin#watch' });
  }
  const watched = new Map(
    flags.filter((flag) => flag.type !== 'PRO_ENDING' && flag.raisedAt >= today.gte).map((flag) => [flag.userId, flag.user.name]),
  );
  if (watched.size > 0) {
    groups.push({ kind: 'WATCH', title: count(watched.size, 'new student to watch', 'new students to watch'), detail: names([...watched.values()]), link: '/admin#watch' });
  }
  for (const [kind, label] of Object.entries(EVENTS)) {
    if (label.level !== 'TODAY') continue;
    const rows = events.filter((event) => event.kind === kind);
    if (rows.length === 0) continue;
    groups.push({ kind, title: rows.length === 1 ? label.one : `${rows.length} ${label.many}`, detail: names(rows.map((row) => row.title)), link: rows[0].link ?? '/admin' });
  }
  return groups;
}

const waiting = { level: 'ACT_NOW', resolvedAt: null, handledAt: null };

export async function listAdminAlerts(now = new Date()) {
  await refreshIfStale();
  const [actNow, today, summaries] = await Promise.all([
    prisma.adminAlert.findMany({
      where: waiting,
      orderBy: { createdAt: 'asc' },
      select: { id: true, kind: true, title: true, body: true, link: true, createdAt: true },
    }),
    todayGroups(now),
    prisma.adminAlert.findMany({
      where: { kind: 'DAILY_SUMMARY' },
      orderBy: { createdAt: 'desc' },
      take: SUMMARIES_SHOWN,
      select: { id: true, title: true, body: true, createdAt: true },
    }),
  ]);
  return { actNow: actNow.map((alert) => ({ ...alert, canHandle: !DO_IT_KINDS.has(alert.kind) })), today, summaries };
}

export async function handleAdminAlert(adminId: string, id: string, now = new Date()) {
  const alert = await prisma.adminAlert.findUnique({ where: { id }, include: { handledBy: { select: { name: true } } } });
  if (!alert || alert.level !== 'ACT_NOW') throw new AppError(404, 'That item no longer exists.');
  if (DO_IT_KINDS.has(alert.kind)) throw new AppError(409, 'This one goes away by itself once it is done.');
  const isEvent = alert.kind in EVENTS;
  const { count: changed } = await prisma.adminAlert.updateMany({
    where: { id, handledAt: null, resolvedAt: null },
    // Nothing will ever tell us that an event's reason has gone, so it is over now.
    data: { handledAt: now, handledById: adminId, ...(isEvent ? { resolvedAt: now } : {}) },
  });
  if (changed === 0) throw new AppError(409, alert.handledBy ? `${alert.handledBy.name} has already handled this.` : 'This has already been sorted out.');
  // The same student is listed in Students to watch.
  if (alert.kind === 'LOCKED_OUT') {
    await prisma.watchFlag.updateMany({
      where: { userId: alert.key.slice('locked:'.length), type: 'LOCKED_OUT', clearedAt: null, handledAt: null },
      data: { handledAt: now, handledById: adminId },
    });
  }
  return { id, title: alert.title };
}

/** Undo for "Mark handled". */
export async function reopenAdminAlert(id: string) {
  const alert = await prisma.adminAlert.findUnique({ where: { id } });
  if (!alert?.handledAt) throw new AppError(404, 'That item is not marked as handled.');
  const isEvent = alert.kind in EVENTS;
  if (alert.resolvedAt && !isEvent) throw new AppError(409, 'This has already been sorted out.');
  await prisma.adminAlert
    .update({ where: { id }, data: { handledAt: null, handledById: null, resolvedAt: null } })
    .catch((error) => {
      // The same thing happened again since, and is on the list already.
      if ((error as { code?: string }).code !== 'P2002') throw error;
    });
  if (alert.kind === 'LOCKED_OUT') {
    await prisma.watchFlag.updateMany({
      where: { userId: alert.key.slice('locked:'.length), type: 'LOCKED_OUT', clearedAt: null, handledAt: alert.handledAt },
      data: { handledAt: null, handledById: null },
    });
  }
  return { id, title: alert.title };
}

// ---------------------------------------------------------------------------
// The 8 pm summary
// ---------------------------------------------------------------------------

export async function buildDailySummary(now = new Date()) {
  const today = { gte: startOfToday(now), lte: now };
  const [signUps, firstQuizzes, practised, daily, leads, groups, actNow] = await Promise.all([
    prisma.user.count({ where: { ...learnerWhere, createdAt: today } }),
    prisma.user.count({
      where: { ...learnerWhere, createdAt: today, quizAttempts: { some: { status: 'SUBMITTED', isDaily: false } } },
    }),
    prisma.user.count({ where: { ...learnerWhere, quizAttempts: { some: { status: 'SUBMITTED', submittedAt: today } } } }),
    prisma.dailyEntry.count({ where: { finishedAt: today } }),
    prisma.lead.groupBy({ by: ['source'], where: { createdAt: today }, _count: true }),
    todayGroups(now),
    prisma.adminAlert.count({ where: waiting }),
  ]);
  const leadCount = (source: LeadSource) => leads.find((row) => row.source === source)?._count ?? 0;
  const newsletter = leadCount(LeadSource.NEWSLETTER);
  const waitlist = leadCount(LeadSource.WAITLIST);

  const quiet = [signUps, practised, daily, newsletter, waitlist, groups.length, actNow].every((value) => value === 0);
  const title = signUps === 0 ? 'No new learners today' : `${count(signUps, 'new learner', 'new learners')} today, ${firstQuizzes} took a first quiz`;
  const lines = [
    `${count(practised, 'student', 'students')} practised today.`,
    `${count(daily, 'person', 'people')} finished the Daily quiz.`,
    ...(newsletter > 0 ? [`${count(newsletter, 'new newsletter sign-up', 'new newsletter sign-ups')}.`] : []),
    ...(waitlist > 0 ? [`${count(waitlist, 'new person', 'new people')} on the waitlist.`] : []),
    ...groups.map((group) => `${group.title}${group.detail ? `: ${group.detail}` : ''}.`),
    ...(actNow > 0 ? [`${count(actNow, 'item is', 'items are')} still waiting under Act now.`] : []),
  ];
  return { quiet, title, lines };
}

/** Once a day, from 8 pm. A day with nothing to say is skipped. */
export async function sendDailySummary(now = new Date()) {
  const key = `summary:${lagosDay(now)}`;
  if ((await prisma.adminAlert.count({ where: { key } })) > 0) return { sent: false };
  const { quiet, title, lines } = await buildDailySummary(now);
  if (quiet) return { sent: false };
  const { count: claimed } = await prisma.adminAlert.createMany({
    data: [{ key, kind: 'DAILY_SUMMARY', level: 'FYI', title, body: lines.join('\n'), createdAt: now }],
    skipDuplicates: true,
  });
  if (claimed === 0) return { sent: false };
  await emailEveryAdmin(`DoLearnn today: ${title}`, [`${title}.`, ...lines]).catch((error) =>
    console.error('Could not email the daily summary:', (error as Error).message),
  );
  return { sent: true };
}

export function startAdminAlerts() {
  const run = () => {
    const now = new Date();
    const hour = new Date(now.getTime() + DAY_MS / 24).getUTCHours();
    refreshIfStale()
      .then(() => (hour >= SUMMARY_HOUR ? sendDailySummary(now) : undefined))
      .catch((error) => console.error('Admin alerts failed:', (error as Error).message));
  };
  run();
  const timer = setInterval(run, SWEEP_EVERY_MS);
  timer.unref();
  return timer;
}
