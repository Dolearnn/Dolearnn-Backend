import { randomUUID } from 'node:crypto';
import { AccountStatus, Prisma, type Role } from '@prisma/client';
import { env } from '../../config/env';
import { AppError } from '../../lib/http';
import { prisma } from '../../lib/prisma';
import { refreshAlertsSoon } from '../alerts/alerts.service';
import { getPlan } from '../billing/billing.service';
import { normalisePhone } from '../billing/checkout-details';
import { listProLearners, myClasses } from '../classes/classes.service';
import { firstNameOf, isAutoOn } from '../messages/auto';
import { messageSent } from '../metrics/events';
import { learnerWhere } from '../metrics/learners';
import { lagosWeekStartOf } from '../metrics/metrics.service';
import { isQuietHour } from '../nudges/nudges';
import { getProgress, getWeakTopics, lagosDay } from '../quiz/quiz.service';
import { practisedDays } from './week.service';

/*
 * The weekly parent report, a Pro feature. On Sunday at 6 pm one report is
 * written for every Pro learner with a parent's number. No WhatsApp sender is
 * connected, so an admin opens each one in WhatsApp and presses send. It links
 * to a page that shows the same week, needs no sign-in and changes nothing.
 * A learner can also send their own week to a parent at any time.
 *
 * Each is a MessageSend row; its random id is the secret part of the link.
 */
export const REPORT = 'parent_report';
const SHARE = 'parent_share';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;
const SEND_AFTER_MS = 6 * DAY_MS + 18 * HOUR_MS;
const SWEEP_EVERY_MS = 10 * 60 * 1000;
/** After this a link stops working. */
const LINK_WORKS_MS = 8 * WEEK_MS;

type Learner = { id: string; role: Role; email: string };
type Kind = typeof REPORT | typeof SHARE;

/** The week whose reports are due: from Sunday 6 pm, and all of Monday in case the server was down. */
export function reportWeek(now: Date) {
  const start = lagosWeekStartOf(now);
  const sinceStart = now.getTime() - start.getTime();
  if (sinceStart >= SEND_AFTER_MS) return start;
  if (sinceStart < DAY_MS) return new Date(start.getTime() - WEEK_MS);
  return null;
}

// ---------------------------------------------------------------------------
// The figures
// ---------------------------------------------------------------------------

/** Questions answered between two moments, and the share that was right. Reviews repeat missed questions, so they carry no score. */
async function practice(userId: string, from: Date, to: Date) {
  const attempts = await prisma.quizAttempt.findMany({
    where: { userId, status: 'SUBMITTED', submittedAt: { gte: from, lt: to } },
    select: { totalQuestions: true, correctCount: true, isReview: true, topicBreakdown: true },
  });
  const scored = attempts.filter((attempt) => !attempt.isReview);
  const asked = scored.reduce((sum, attempt) => sum + attempt.totalQuestions, 0);
  const correct = scored.reduce((sum, attempt) => sum + (attempt.correctCount ?? 0), 0);
  return {
    questions: attempts.reduce((sum, attempt) => sum + attempt.totalQuestions, 0),
    scorePercent: asked > 0 ? Math.round((correct / asked) * 100) : null,
    topicIds: new Set(
      attempts.flatMap(({ topicBreakdown }) =>
        Array.isArray(topicBreakdown) ? (topicBreakdown as Array<{ topicId: string }>).map((topic) => topic.topicId) : [],
      ),
    ),
  };
}

export async function getWeekReport(user: Learner & { name: string }, weekStart: Date, now = new Date()) {
  const weekEnd = new Date(weekStart.getTime() + WEEK_MS);
  const [days, week, before, progress, weak, classes, profile] = await Promise.all([
    practisedDays(user.id, weekStart),
    practice(user.id, weekStart, weekEnd),
    practice(user.id, new Date(weekStart.getTime() - WEEK_MS), weekStart),
    getProgress(user, {}, weekEnd),
    getWeakTopics(user, {}),
    myClasses(user.id, now),
    prisma.learnerProfile.findUnique({ where: { userId: user.id }, select: { examDate: true, externalExams: true } }),
  ]);
  // Only a topic they worked on this week: last month's gain is not this week's news.
  const improved = progress.subjects
    .flatMap((subject) => subject.topics.map((topic) => ({ ...topic, subject: subject.subject.name })))
    .filter((topic) => topic.change === 'improved' && week.topicIds.has(topic.topicId))
    .sort((a, b) => b.changePoints - a.changePoints)[0];
  const focus = weak.topics.find((topic) => topic.isWeak && topic.topicId !== improved?.topicId);
  const examDays = profile?.examDate ? Math.ceil((profile.examDate.getTime() - now.getTime()) / DAY_MS) : -1;

  return {
    firstName: firstNameOf(user.name),
    weekStart: lagosDay(weekStart),
    weekEnd: lagosDay(new Date(weekEnd.getTime() - 1)),
    // 0 is Monday, 7 once the week is over.
    today: Math.min(7, Math.floor((now.getTime() - weekStart.getTime()) / DAY_MS)),
    days,
    practiceDays: days.filter(Boolean).length,
    questions: week.questions,
    scorePercent: week.scorePercent,
    lastWeekPercent: before.scorePercent,
    improved: improved
      ? { name: improved.name, subject: improved.subject, from: improved.baselinePercent, to: improved.latestPercent }
      : null,
    focus: focus ? { name: focus.name, subject: focus.subject.name, percent: focus.accuracyPercent } : null,
    nextClass: classes.isPro && classes.next ? { subject: classes.next.subjectName, startsAt: classes.next.startsAt } : null,
    exam: examDays >= 0 ? { name: profile!.externalExams.join(' and ') || 'the exam', days: examDays } : null,
  };
}

export type WeekReport = Awaited<ReturnType<typeof getWeekReport>>;

// ---------------------------------------------------------------------------
// The message
// ---------------------------------------------------------------------------

const count = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

function dayMonth(day: string) {
  return new Date(`${day}T12:00:00+01:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'Africa/Lagos' });
}

function classTime(date: Date) {
  const day = date.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'Africa/Lagos' });
  const time = date.toLocaleTimeString('en-GB', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Africa/Lagos' });
  return `${day}, ${time.replace(':00', '')}`;
}

const linkTo = (id: string) => `${env.FRONTEND_URL.replace(/\/+$/, '')}/report/${id}`;

/** `greeting` is null when the learner sends it themselves. */
export function reportText(report: WeekReport, link: string, greeting: string | null) {
  const week = `${dayMonth(report.weekStart)} to ${dayMonth(report.weekEnd)}`;
  const lines = [
    report.practiceDays > 0
      ? `Practised on ${count(report.practiceDays, 'day')}${report.questions > 0 ? `, ${count(report.questions, 'question')}` : ''}`
      : 'No practice this week',
    report.scorePercent !== null
      ? `Score: ${report.scorePercent}%${report.lastWeekPercent !== null ? ` (last week ${report.lastWeekPercent}%)` : ''}`
      : null,
    report.improved ? `Most improved: ${report.improved.name}, from ${report.improved.from}% to ${report.improved.to}%` : null,
    report.focus ? `Next focus: ${report.focus.name}` : null,
    report.nextClass ? `Next live class: ${report.nextClass.subject}, ${classTime(report.nextClass.startsAt)}` : null,
  ].filter((line) => line !== null);
  return [
    ...(greeting ? [greeting, ''] : []),
    `*${report.firstName}'s week on DoLearnn*`,
    week,
    '',
    ...lines.map((line) => `• ${line}`),
    '',
    `See progress: ${link}`,
    ...(greeting ? ['', 'To stop these reports, open the link and tap “Stop these reports”.'] : []),
  ].join('\n');
}

/** Writes the week's report once. Null when it was already there. */
async function write(kind: Kind, learner: Learner & { name: string }, weekStart: Date, greeting: string | null, now: Date) {
  const report = await getWeekReport(learner, weekStart, now);
  const id = randomUUID();
  const { count: written } = await prisma.messageSend.createMany({
    data: [
      {
        id,
        userId: learner.id,
        kind,
        goal: 'OPEN',
        title: 'Weekly parent report',
        body: reportText(report, linkTo(id), greeting),
        cta: 'See progress',
        link: `/report/${id}`,
        day: report.weekEnd,
        sentAt: now,
      },
    ],
    skipDuplicates: true,
  });
  return written === 1 ? id : null;
}

// ---------------------------------------------------------------------------
// Sunday, 6 pm
// ---------------------------------------------------------------------------

/** Pro learners, split by whether a report can reach a parent. Staff test accounts are left out. */
async function proLearners(now: Date) {
  const pro = await listProLearners(now);
  const profiles = await prisma.learnerProfile.findMany({
    where: { userId: { in: pro.map((learner) => learner.id) }, user: learnerWhere },
    select: { userId: true, parentWhatsapp: true, parentReportsOffAt: true, guardianName: true },
  });
  const byId = new Map(profiles.map((profile) => [profile.userId, profile]));
  const known = pro.flatMap((learner) => {
    const profile = byId.get(learner.id);
    return profile ? [{ learner, profile }] : [];
  });
  return {
    ready: known.filter(({ profile }) => profile.parentWhatsapp && !profile.parentReportsOffAt),
    noNumber: known.filter(({ profile }) => !profile.parentWhatsapp).length,
    stopped: known.filter(({ profile }) => profile.parentWhatsapp && profile.parentReportsOffAt).length,
  };
}

export async function prepareParentReports(now = new Date()) {
  const weekStart = reportWeek(now);
  if (!weekStart || !(await isAutoOn(REPORT))) return { prepared: 0 };
  // Whoever was on Pro on Sunday evening, also when this runs on Monday.
  const { ready } = await proLearners(new Date(weekStart.getTime() + SEND_AFTER_MS));
  const day = lagosDay(new Date(weekStart.getTime() + WEEK_MS - 1));
  const written = await prisma.messageSend.findMany({
    where: { kind: REPORT, day, userId: { in: ready.map(({ learner }) => learner.id) } },
    select: { userId: true },
  });
  const has = new Set(written.map((row) => row.userId));
  let prepared = 0;
  for (const { learner, profile } of ready) {
    if (has.has(learner.id)) continue;
    try {
      const greeting = profile.guardianName ? `Hello ${profile.guardianName},` : 'Hello,';
      if (await write(REPORT, learner, weekStart, greeting, now)) prepared += 1;
    } catch (error) {
      // One learner's data must not cost the others their report. The next sweep tries again.
      console.error(`Parent report for ${learner.id} failed:`, (error as Error).message);
    }
  }
  if (prepared > 0) refreshAlertsSoon();
  return { prepared };
}

export function startParentReports() {
  let running = false;
  const run = () => {
    if (running) return;
    running = true;
    prepareParentReports()
      .then(({ prepared }) => {
        if (prepared > 0) console.info(`Prepared ${prepared} parent report(s).`);
      })
      .catch((error) => console.error('Parent reports failed:', (error as Error).message))
      .finally(() => {
        running = false;
      });
  };
  run();
  const timer = setInterval(run, SWEEP_EVERY_MS);
  timer.unref();
  return timer;
}

// ---------------------------------------------------------------------------
// Admin: sending them
// ---------------------------------------------------------------------------

const whatsappLink = (phone: string | null, text: string) =>
  `https://wa.me/${phone ? phone.replace(/\D/g, '') : ''}?text=${encodeURIComponent(text)}`;

/** The latest Sunday's reports, unsent first, and who the next ones are for. */
export async function listParentReports(now = new Date()) {
  const latest = await prisma.messageSend.findFirst({
    where: { kind: REPORT, user: learnerWhere },
    orderBy: { day: 'desc' },
    select: { day: true },
  });
  const [on, people, rows] = await Promise.all([
    isAutoOn(REPORT),
    proLearners(now),
    latest
      ? prisma.messageSend.findMany({
          where: { kind: REPORT, day: latest.day, user: learnerWhere },
          select: {
            id: true,
            body: true,
            whatsappAt: true,
            openedAt: true,
            user: {
              select: {
                name: true,
                learnerProfile: { select: { parentWhatsapp: true, guardianName: true, parentReportsOffAt: true } },
              },
            },
          },
        })
      : [],
  ]);
  const reports = rows.map(({ id, body, whatsappAt, openedAt, user }) => {
    const profile = user!.learnerProfile;
    const stopped = Boolean(profile?.parentReportsOffAt);
    return {
      id,
      name: user!.name,
      parentName: profile?.guardianName ?? null,
      text: body,
      whatsappAt,
      opened: openedAt !== null,
      stopped,
      // The number as it is now: it may have been corrected since Sunday.
      whatsappUrl: !stopped && profile?.parentWhatsapp ? whatsappLink(profile.parentWhatsapp, body) : null,
    };
  });
  reports.sort((a, b) => Number(Boolean(a.whatsappAt)) - Number(Boolean(b.whatsappAt)) || a.name.localeCompare(b.name));
  return {
    on,
    weekEnd: latest?.day ?? null,
    reports,
    next: { ready: people.ready.length, noNumber: people.noNumber, stopped: people.stopped },
    quietNow: isQuietHour(now),
  };
}

/** The admin opened the prepared report in WhatsApp. */
export async function markParentReportSent(id: string, now = new Date()) {
  const row = await prisma.messageSend.findFirst({
    where: { id, kind: REPORT },
    select: { whatsappAt: true, title: true, link: true, user: { select: { id: true, role: true, name: true } } },
  });
  if (!row?.user) throw new AppError(404, 'That report no longer exists.');
  const { count: marked } = await prisma.messageSend.updateMany({ where: { id, whatsappAt: null }, data: { whatsappAt: now } });
  if (marked === 1) {
    messageSent({ user: row.user, kind: REPORT, title: row.title, channels: ['whatsapp'], link: row.link });
    refreshAlertsSoon();
  }
  return { name: row.user.name };
}

// ---------------------------------------------------------------------------
// The learner's own card
// ---------------------------------------------------------------------------

/** This week so far, ready to send, and where the Sunday report goes. */
export async function getMyParentReport(user: Learner, now = new Date()) {
  const [account, profile, plan] = await Promise.all([
    prisma.user.findUniqueOrThrow({ where: { id: user.id }, select: { name: true } }),
    prisma.learnerProfile.findUnique({
      where: { userId: user.id },
      select: { parentWhatsapp: true, parentReportsOffAt: true },
    }),
    getPlan(user.id, now),
  ]);
  if (plan.plan !== 'PRO') return { isPro: false as const };
  const learner = { ...user, name: account.name };
  const weekStart = lagosWeekStartOf(now);
  const day = lagosDay(new Date(weekStart.getTime() + WEEK_MS - 1));
  const find = () => prisma.messageSend.findFirst({ where: { userId: user.id, kind: SHARE, day }, select: { id: true } });
  const existing = await find();
  const id = existing?.id ?? (await write(SHARE, learner, weekStart, null, now)) ?? (await find())!.id;
  const report = await getWeekReport(learner, weekStart, now);
  const text = reportText(report, linkTo(id), null);
  return {
    isPro: true as const,
    text,
    link: linkTo(id),
    whatsappUrl: whatsappLink(profile?.parentWhatsapp ?? null, text),
    parent: { whatsapp: profile?.parentWhatsapp ?? null, on: Boolean(profile?.parentWhatsapp) && !profile?.parentReportsOffAt },
  };
}

/** Where the Sunday report goes, and whether it goes. */
export async function saveParentContact(userId: string, input: { whatsapp?: string; on: boolean }, now = new Date()) {
  const whatsapp = input.whatsapp === undefined ? undefined : normalisePhone(input.whatsapp);
  if (whatsapp === null) throw new AppError(400, 'Enter a WhatsApp number like 0803 123 4567.');
  const data = { ...(whatsapp ? { parentWhatsapp: whatsapp } : {}), parentReportsOffAt: input.on ? null : now };
  const saved = await prisma.learnerProfile.upsert({
    where: { userId },
    create: { userId, ...data },
    update: data,
    select: { parentWhatsapp: true, parentReportsOffAt: true },
  });
  return { whatsapp: saved.parentWhatsapp, on: Boolean(saved.parentWhatsapp) && !saved.parentReportsOffAt };
}

// ---------------------------------------------------------------------------
// The parent's page: no sign-in, read only
// ---------------------------------------------------------------------------

async function reportRow(id: string, now: Date) {
  const row = await prisma.messageSend.findFirst({
    where: {
      id,
      kind: { in: [REPORT, SHARE] },
      sentAt: { gt: new Date(now.getTime() - LINK_WORKS_MS) },
      user: { status: AccountStatus.ACTIVE },
    },
    select: {
      day: true,
      user: {
        select: { id: true, role: true, email: true, name: true, learnerProfile: { select: { parentReportsOffAt: true, parentWhatsapp: true } } },
      },
    },
  } satisfies Prisma.MessageSendFindFirstArgs);
  if (!row?.user) throw new AppError(404, 'This report is no longer available.');
  return { ...row, user: row.user };
}

export async function getPublicReport(id: string, now = new Date()) {
  const { day, user } = await reportRow(id, now);
  const { learnerProfile, ...learner } = user;
  const report = await getWeekReport(learner, lagosWeekStartOf(new Date(`${day}T12:00:00+01:00`)), now);
  return {
    ...report,
    // Null when no Sunday report is set up, so there is nothing to stop.
    reportsOn: learnerProfile?.parentWhatsapp ? !learnerProfile.parentReportsOffAt : null,
  };
}

/** The parent stops the Sunday reports, or starts them again. */
export async function setReportsFromLink(id: string, on: boolean, now = new Date()) {
  const { user } = await reportRow(id, now);
  await prisma.learnerProfile.updateMany({ where: { userId: user.id }, data: { parentReportsOffAt: on ? null : now } });
  refreshAlertsSoon();
  return { reportsOn: on };
}
