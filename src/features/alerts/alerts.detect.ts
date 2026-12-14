import { AccountStatus, CancellationRequester, PlanPurchaseStatus } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { getAiBudget, WARN_PERCENT } from '../ai/ai-spend';
import { getPlans } from '../billing/plans';
import { learnerWhere } from '../metrics/learners';
import { getWatchSettings } from '../watch/watch.service';

/*
 * What an admin has to act on right now, read from the data itself, so an item
 * goes away when the work is done. Read-only: alerts.service.ts keeps the list.
 */
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const TUTOR_WAIT_MS = DAY_MS;
// Older than this is history, not news: it keeps an item up but never starts one.
const TUTOR_FRESH_MS = 30 * DAY_MS;
const PAYMENT_FRESH_MS = 3 * DAY_MS;
const PAYMENT_LOOKBACK_MS = 60 * DAY_MS;
const CLASS_LINK_MS = HOUR_MS;
const LESSON_LINK_MS = DAY_MS;
// A report about last week is old news by Wednesday.
const PARENT_REPORT_MS = 3 * DAY_MS;

export type FoundAlert = { key: string; kind: string; title: string; body: string; link: string; fresh: boolean };

const when = (date: Date) =>
  date.toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Africa/Lagos' }).replace(':00', '');

async function waitingTutorRequests(now: Date): Promise<FoundAlert[]> {
  const students = await prisma.student.findMany({
    where: {
      status: AccountStatus.ACTIVE,
      assignedTeacherId: null,
      subjectAssignments: { none: {} },
      intake: { createdAt: { lt: new Date(now.getTime() - TUTOR_WAIT_MS) } },
      parent: { user: { isTest: false, status: AccountStatus.ACTIVE } },
    },
    select: { id: true, fullName: true, intake: { select: { subject: true, subjects: true, subjectOther: true, createdAt: true } } },
  });
  return students.map((student) => {
    const intake = student.intake!;
    const subjects = [...intake.subjects.filter((subject) => subject !== 'Other'), ...(intake.subjectOther ? [intake.subjectOther] : [])];
    const list = subjects.length ? subjects : [intake.subject];
    return {
      key: `tutor:${student.id}`,
      kind: 'TUTOR_WAITING',
      title: `${student.fullName} is waiting for a tutor`,
      body: `Asked ${when(intake.createdAt)} for ${list.slice(0, 2).join(' and ')}${list.length > 2 ? ` and ${list.length - 2} more` : ''}.`,
      link: '/admin/intakes',
      fresh: now.getTime() - intake.createdAt.getTime() < TUTOR_FRESH_MS,
    };
  });
}

async function lockedOut(): Promise<FoundAlert[]> {
  const { failedSignIns } = await getWatchSettings();
  const users = await prisma.user.findMany({
    where: {
      ...learnerWhere,
      status: AccountStatus.ACTIVE,
      failedSignIns: { gte: failedSignIns },
      // Already handled in Students to watch.
      watchFlags: { none: { type: 'LOCKED_OUT', clearedAt: null, handledAt: { not: null } } },
    },
    select: { id: true, name: true, failedSignIns: true },
  });
  return users.map((user) => ({
    key: `locked:${user.id}`,
    kind: 'LOCKED_OUT',
    title: `${user.name} is locked out`,
    body: 'Wrong password several times in a row. Send a reset link so they can get back in.',
    link: `/admin/unlock/${user.id}`,
    fresh: true,
  }));
}

async function failedPayments(now: Date): Promise<FoundAlert[]> {
  const [failed, plans] = await Promise.all([
    prisma.planPurchase.findMany({
      where: {
        status: PlanPurchaseStatus.FAILED,
        updatedAt: { gte: new Date(now.getTime() - PAYMENT_LOOKBACK_MS) },
        user: learnerWhere,
      },
      orderBy: { updatedAt: 'desc' },
      select: {
        userId: true,
        amount: true,
        product: true,
        createdAt: true,
        updatedAt: true,
        user: { select: { name: true, planPurchases: { where: { status: PlanPurchaseStatus.PAID }, select: { createdAt: true } } } },
      },
    }),
    getPlans(),
  ]);
  const latest = new Map<string, (typeof failed)[number]>();
  for (const row of failed) if (!latest.has(row.userId)) latest.set(row.userId, row);
  return [...latest.values()]
    // Tried again and paid: nothing to do.
    .filter((row) => !row.user.planPurchases.some((paid) => paid.createdAt >= row.createdAt))
    .map((row) => ({
      key: `payment:${row.userId}`,
      kind: 'PAYMENT_FAILED',
      title: `${row.user.name}'s payment failed`,
      body: `${plans.find((plan) => plan.product === row.product)?.name ?? 'Pro'}, ₦${row.amount.toLocaleString('en-NG')}. Ask if they need help paying.`,
      link: '/admin/payments',
      fresh: now.getTime() - row.updatedAt.getTime() < PAYMENT_FRESH_MS,
    }));
}

async function reportedQuestions(): Promise<FoundAlert[]> {
  const open = await prisma.questionReport.groupBy({ by: ['kind', 'questionId'], where: { status: 'OPEN' } });
  if (open.length === 0) return [];
  return [
    {
      key: 'reports',
      kind: 'QUESTION_REPORTED',
      title: open.length === 1 ? '1 reported question to check' : `${open.length} reported questions to check`,
      body: 'A student or the AI tutor says something is wrong with them.',
      link: '/admin/questions',
      fresh: true,
    },
  ];
}

async function missingLinks(now: Date): Promise<FoundAlert[]> {
  const noLink = { OR: [{ meetLink: null }, { meetLink: '' }] };
  const [classes, lessons] = await Promise.all([
    prisma.liveClass.findMany({
      where: { published: true, cancelledAt: null, startsAt: { gt: now, lte: new Date(now.getTime() + CLASS_LINK_MS) }, ...noLink },
      select: { id: true, subjectName: true, startsAt: true },
    }),
    prisma.session.findMany({
      where: { status: 'UPCOMING', startsAt: { gt: now, lte: new Date(now.getTime() + LESSON_LINK_MS) }, ...noLink },
      select: { id: true, subject: true, startsAt: true, student: { select: { fullName: true } } },
    }),
  ]);
  return [
    ...classes.map((row) => ({
      key: `class-link:${row.id}`,
      kind: 'CLASS_NO_LINK',
      title: `${row.subjectName} class has no link`,
      body: `It starts ${when(row.startsAt)}. Students cannot join without one.`,
      link: '/admin/classes',
      fresh: true,
    })),
    ...lessons.map((row) => ({
      key: `lesson-link:${row.id}`,
      kind: 'CLASS_NO_LINK',
      title: `${row.student.fullName}'s ${row.subject} lesson has no link`,
      body: `It starts ${when(row.startsAt)}.`,
      link: '/admin/sessions',
      fresh: true,
    })),
  ];
}

async function pendingRequests(): Promise<FoundAlert[]> {
  const [changes, bookings] = await Promise.all([
    prisma.cancellationRequest.findMany({
      where: { status: 'PENDING' },
      select: {
        id: true,
        requestedBy: true,
        session: { select: { subject: true, startsAt: true, student: { select: { fullName: true } }, teacher: { select: { firstName: true, lastName: true } } } },
      },
    }),
    prisma.sessionBookingRequest.findMany({
      where: { status: 'PENDING' },
      select: { id: true, subject: true, sessionsRequested: true, student: { select: { fullName: true } } },
    }),
  ]);
  return [
    ...changes.map(({ id, requestedBy, session }) => {
      const byTeacher = requestedBy === CancellationRequester.TEACHER;
      return {
        key: `change:${id}`,
        kind: 'LESSON_REQUEST',
        title: byTeacher
          ? `${session.teacher.firstName} ${session.teacher.lastName} asks to move a lesson`
          : `${session.student.fullName} asks to cancel a lesson`,
        body: `${session.subject}${byTeacher ? ` with ${session.student.fullName}` : ''}, ${when(session.startsAt)}.`,
        link: '/admin/sessions',
        fresh: true,
      };
    }),
    ...bookings.map((row) => ({
      key: `booking:${row.id}`,
      kind: 'LESSON_REQUEST',
      title: `${row.student.fullName} asks for lessons`,
      body: `${row.sessionsRequested} weekly ${row.subject} ${row.sessionsRequested === 1 ? 'lesson' : 'lessons'}.`,
      link: '/admin/sessions',
      fresh: true,
    })),
  ];
}

async function parentReportsToSend(now: Date): Promise<FoundAlert[]> {
  const waiting = await prisma.messageSend.findMany({
    where: {
      kind: 'parent_report',
      whatsappAt: null,
      sentAt: { gt: new Date(now.getTime() - PARENT_REPORT_MS) },
      user: { ...learnerWhere, learnerProfile: { parentWhatsapp: { not: null }, parentReportsOffAt: null } },
    },
    select: { day: true },
  });
  if (waiting.length === 0) return [];
  return [
    {
      key: `parent-reports:${waiting[0].day}`,
      kind: 'PARENT_REPORTS',
      title: waiting.length === 1 ? '1 parent report to send' : `${waiting.length} parent reports to send`,
      body: 'They are written and ready. Open each one in WhatsApp and press send.',
      link: '/admin/messages?tab=parents',
      fresh: true,
    },
  ];
}

/** Goes away when the limit is raised or a new month starts. */
async function aiSpending(now: Date): Promise<FoundAlert[]> {
  const { month, limitUsd, spentUsd, reached } = await getAiBudget(now);
  // A limit of zero is AI switched off on purpose.
  if (limitUsd === 0 || spentUsd * 100 < limitUsd * WARN_PERCENT) return [];
  return [
    {
      key: `ai-spend:${month}:${limitUsd}:${reached ? 'reached' : 'near'}`,
      kind: 'AI_SPENDING',
      title: reached ? "This month's AI limit is used up" : `AI spending has passed ${WARN_PERCENT}% of this month's limit`,
      body: reached
        ? `The $${limitUsd} limit is spent. New AI answers are paused until next month or until you raise it. Saved ones still open.`
        : `At $${limitUsd} this month, new AI answers pause. Saved ones still open.`,
      link: '/admin/insights/ai',
      fresh: true,
    },
  ];
}

export async function findAdminAlerts(now: Date) {
  return (
    await Promise.all([
      lockedOut(),
      missingLinks(now),
      failedPayments(now),
      waitingTutorRequests(now),
      pendingRequests(),
      reportedQuestions(),
      parentReportsToSend(now),
      // The other alerts matter more than this one, so it cannot take them down.
      aiSpending(now).catch((error: Error): FoundAlert[] => {
        console.error('Could not check the AI spending:', error.message);
        return [];
      }),
    ])
  ).flat();
}
