import { Prisma, Role } from '@prisma/client';
import { AppError } from '../../lib/http';
import { prisma } from '../../lib/prisma';
import { getPlan } from '../billing/billing.service';
import { classFit } from '../classes/classes.rules';
import { placementsFor } from '../classes/classes.service';
import { ProductEvent, trackEvent } from '../metrics/events';
import { lagosWeekStartOf } from '../metrics/metrics.service';
import { createNotification } from '../notifications/notification.service';
import { getAttempt, lagosDay } from '../quiz/quiz.service';

/*
 * My Week: the learner's own weekly targets and how the week is going, this
 * week's scores beside last week's, their latest retake, and a 3-question
 * self-check on Sundays that the teachers of their live classes can read.
 * Weeks run Monday to Sunday, Lagos time.
 */

type Learner = { id: string; role: Role; email: string };

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;
/** A move of this many points is a real change; smaller ones are luck. */
export const REAL_CHANGE_POINTS = 10;
/** Confidence at or under this is flagged to the teacher. */
export const LOW_CONFIDENCE = 2;
const TEACHER_WEEKS = 4;

export type GoalInput = { practiceDays: number; classes: number; retakes: number };
export type SelfCheckInput = { confidence: number; hardest: string; attended?: 'ALL' | 'SOME' | 'NONE' };

/**
 * The week a self-check is about. Open on Sunday for the week ending that day,
 * and on Monday for anyone who missed it; closed otherwise.
 */
export function selfCheckWeek(now: Date) {
  const start = lagosWeekStartOf(now);
  const day = Math.floor((now.getTime() - start.getTime()) / DAY_MS);
  if (day === 6) return start;
  if (day === 0) return new Date(start.getTime() - WEEK_MS);
  return null;
}

/**
 * The live classes of one week that were this learner's: placed in them while
 * on Pro, or joined.
 */
async function classesOfWeek(userId: string, start: Date) {
  const [classes, purchases, freeDays, profile] = await Promise.all([
    prisma.liveClass.findMany({
      where: { published: true, cancelledAt: null, startsAt: { gte: start, lt: new Date(start.getTime() + WEEK_MS) } },
      orderBy: { startsAt: 'asc' },
      select: {
        kind: true,
        department: true,
        startsAt: true,
        teacherId: true,
        attendance: { where: { userId }, select: { id: true } },
      },
    }),
    prisma.planPurchase.findMany({
      where: { userId, status: 'PAID', refundedAt: null },
      select: { startsAt: true, endsAt: true },
    }),
    prisma.proBonus.findMany({ where: { userId, cancelledAt: null }, select: { startsAt: true, endsAt: true } }),
    prisma.learnerProfile.findUnique({ where: { userId }, select: { department: true } }),
  ]);
  if (classes.length === 0) return [];
  const placement = (await placementsFor([{ id: userId, learnerProfile: profile }])).get(userId)!;
  return classes
    .map((row) => ({ startsAt: row.startsAt, teacherId: row.teacherId, joined: row.attendance.length > 0, row }))
    .filter(({ row, joined }) => {
      const onPro = [...purchases, ...freeDays].some((pro) => pro.startsAt && pro.endsAt && pro.startsAt <= row.startsAt && pro.endsAt > row.startsAt);
      return joined || (onPro && classFit(row, placement) === 'PLACED');
    })
    .map(({ row: _row, ...own }) => own);
}

/** The days of the week with a finished quiz, Daily or Arena game, as [Mon..Sun]. */
export async function practisedDays(userId: string, start: Date) {
  const range = { gte: start, lt: new Date(start.getTime() + WEEK_MS) };
  const [quizzes, dailies] = await Promise.all([
    prisma.quizAttempt.findMany({ where: { userId, status: 'SUBMITTED', submittedAt: range }, select: { submittedAt: true } }),
    prisma.dailyEntry.findMany({ where: { userId, finishedAt: range }, select: { finishedAt: true } }),
  ]);
  const days = Array.from({ length: 7 }, () => false);
  for (const at of [...quizzes.map((row) => row.submittedAt), ...dailies.map((row) => row.finishedAt)]) {
    if (at) days[Math.floor((at.getTime() - start.getTime()) / DAY_MS)] = true;
  }
  return days;
}

type SubjectRow = { name: string; now_score: number | null; now_count: bigint; before_score: number | null; before_count: bigint };

/**
 * Average quiz score per subject, this week and last. Only ordinary
 * one-subject quizzes: reviews and retakes ask the learner's hardest
 * questions again, and the Daily and UTME papers mix subjects.
 */
async function subjectScores(userId: string, start: Date) {
  const rows = await prisma.$queryRaw<SubjectRow[]>(Prisma.sql`
    SELECT s."name",
           AVG(a."scorePercent") FILTER (WHERE a."submittedAt" >= ${start})::float8 AS now_score,
           COUNT(*) FILTER (WHERE a."submittedAt" >= ${start}) AS now_count,
           AVG(a."scorePercent") FILTER (WHERE a."submittedAt" < ${start})::float8 AS before_score,
           COUNT(*) FILTER (WHERE a."submittedAt" < ${start}) AS before_count
    FROM "QuizAttempt" a JOIN "Subject" s ON s."id" = a."subjectId"
    WHERE a."userId" = ${userId} AND a."status" = 'SUBMITTED' AND a."scorePercent" IS NOT NULL
      AND NOT a."isReview" AND NOT a."isDaily" AND NOT a."isUtme"
      AND a."retakeOfAttemptId" IS NULL AND CARDINALITY(a."subjectIds") <= 1
      AND a."submittedAt" >= ${new Date(start.getTime() - WEEK_MS)} AND a."submittedAt" < ${new Date(start.getTime() + WEEK_MS)}
    GROUP BY s."id", s."name"
    ORDER BY s."name"
  `);
  return rows.map((row) => {
    const now = row.now_score === null ? null : Math.round(row.now_score);
    const before = row.before_score === null ? null : Math.round(row.before_score);
    return {
      name: row.name,
      now,
      nowQuizzes: Number(row.now_count),
      before,
      beforeQuizzes: Number(row.before_count),
      change: now === null || before === null ? null : now - before,
    };
  });
}

/** The latest retake that can be compared, with the same numbers its result page shows. */
async function latestRetake(user: Learner) {
  const recent = await prisma.quizAttempt.findMany({
    where: { userId: user.id, status: 'SUBMITTED', retakeOfAttemptId: { not: null } },
    orderBy: { submittedAt: 'desc' },
    take: 3,
    select: { id: true, submittedAt: true, subject: { select: { name: true } } },
  });
  for (const attempt of recent) {
    const view = await getAttempt(user, attempt.id);
    const retake = 'result' in view ? view.result?.retake : null;
    if (!retake) continue;
    return {
      attemptId: attempt.id,
      subject: attempt.subject.name,
      at: attempt.submittedAt,
      before: retake.beforePercent,
      after: retake.afterPercent,
      change: retake.changePoints,
      topics: retake.topics.map((topic) => ({ name: topic.name, before: topic.beforePercent, after: topic.afterPercent })),
    };
  }
  return null;
}

/** The learner's weakest topics that week, offered as answers to "What was hardest?". */
async function hardestTopics(userId: string, start: Date) {
  const attempts = await prisma.quizAttempt.findMany({
    where: { userId, status: 'SUBMITTED', submittedAt: { gte: start, lt: new Date(start.getTime() + WEEK_MS) } },
    select: { topicBreakdown: true },
  });
  const topics = new Map<string, { attempted: number; correct: number }>();
  for (const { topicBreakdown } of attempts) {
    if (!Array.isArray(topicBreakdown)) continue;
    for (const topic of topicBreakdown as Array<{ name: string; attempted: number; correct: number }>) {
      const sum = topics.get(topic.name) ?? { attempted: 0, correct: 0 };
      topics.set(topic.name, { attempted: sum.attempted + topic.attempted, correct: sum.correct + topic.correct });
    }
  }
  return [...topics]
    .filter(([, sum]) => sum.attempted > 0 && sum.correct < sum.attempted)
    .sort(([, a], [, b]) => a.correct / a.attempted - b.correct / b.attempted || b.attempted - a.attempted)
    .slice(0, 3)
    .map(([name]) => name);
}

async function selfCheckFor(userId: string, now: Date) {
  const week = selfCheckWeek(now);
  if (!week) return null;
  const answered = await prisma.selfCheck.findUnique({
    where: { userId_weekStart: { userId, weekStart: lagosDay(week) } },
    select: { confidence: true, hardest: true, attended: true, teacherIds: true },
  });
  if (answered) {
    const { teacherIds, ...answers } = answered;
    return { weekStart: lagosDay(week), answers, teacherReads: teacherIds.length > 0, askAttendance: false, suggestions: [] };
  }
  const classes = (await classesOfWeek(userId, week)).filter((row) => row.startsAt <= now);
  return {
    weekStart: lagosDay(week),
    answers: null,
    teacherReads: classes.some((row) => row.teacherId),
    askAttendance: classes.length > 0,
    suggestions: await hardestTopics(userId, week),
  };
}

export async function getMyWeek(user: Learner, now = new Date()) {
  const start = lagosWeekStartOf(now);
  const [goal, days, classes, retakes, subjects, retake, selfCheck, plan] = await Promise.all([
    prisma.weeklyGoal.findUnique({
      where: { userId: user.id },
      select: { practiceDays: true, classes: true, retakes: true },
    }),
    practisedDays(user.id, start),
    classesOfWeek(user.id, start),
    prisma.quizAttempt.count({
      where: {
        userId: user.id,
        status: 'SUBMITTED',
        retakeOfAttemptId: { not: null },
        submittedAt: { gte: start, lt: new Date(start.getTime() + WEEK_MS) },
      },
    }),
    subjectScores(user.id, start),
    latestRetake(user),
    selfCheckFor(user.id, now),
    getPlan(user.id, now),
  ]);
  return {
    weekStart: lagosDay(start),
    today: Math.floor((now.getTime() - start.getTime()) / DAY_MS),
    isPro: plan.plan === 'PRO',
    goal,
    progress: {
      days,
      practiceDays: days.filter(Boolean).length,
      classes: classes.filter((row) => row.joined).length,
      retakes,
    },
    classesThisWeek: classes.length,
    subjects,
    realChangePoints: REAL_CHANGE_POINTS,
    retake,
    selfCheck,
  };
}

export async function saveGoal(user: Learner, input: GoalInput) {
  return prisma.weeklyGoal.upsert({
    where: { userId: user.id },
    create: { userId: user.id, ...input },
    update: input,
    select: { practiceDays: true, classes: true, retakes: true },
  });
}

export async function saveSelfCheck(user: Learner, input: SelfCheckInput, now = new Date()) {
  const week = selfCheckWeek(now);
  if (!week) throw new AppError(409, 'The weekly check opens on Sunday.', 'CHECK_CLOSED');
  const weekStart = lagosDay(week);
  const classes = (await classesOfWeek(user.id, week)).filter((row) => row.startsAt <= now);
  if (classes.length > 0 && !input.attended) throw new AppError(400, 'Tell us whether you joined your live classes.');
  const teacherIds = [...new Set(classes.flatMap((row) => row.teacherId ?? []))];

  const { count } = await prisma.selfCheck.createMany({
    data: [
      {
        userId: user.id,
        weekStart,
        confidence: input.confidence,
        hardest: input.hardest,
        attended: classes.length > 0 ? input.attended : null,
        teacherIds,
      },
    ],
    skipDuplicates: true,
  });
  if (count === 0) throw new AppError(409, 'You have already done this week’s check.', 'CHECK_DONE');

  trackEvent({
    user,
    event: ProductEvent.SELF_CHECK_DONE,
    summary: 'Did the Sunday self-check',
    metadata: { weekStart, confidence: input.confidence, attended: input.attended ?? null },
  });
  void tellTeachers(teacherIds, weekStart).catch((error) =>
    console.error('Could not tell the teacher about self-checks', (error as Error).message),
  );
  return { weekStart, sentToTeacher: teacherIds.length > 0 };
}

/** One note per teacher per week, when the first answer arrives; the rest wait on their Live classes page. */
async function tellTeachers(teacherIds: string[], weekStart: string) {
  const link = `/teacher/classes?check=${weekStart}`;
  const teachers = await prisma.teacherProfile.findMany({ where: { id: { in: teacherIds } }, select: { userId: true } });
  for (const { userId } of teachers) {
    if ((await prisma.notification.count({ where: { userId, link } })) > 0) continue;
    await createNotification(
      {
        userId,
        role: Role.TEACHER,
        title: 'Your students’ weekly checks are coming in',
        body: 'See how confident they feel and what they found hardest, on your Live classes page.',
        link,
      },
      undefined,
      { email: false },
    );
  }
}

/** The answers from a teacher's live-class students over the last 4 weeks, least confident first. */
export async function teacherSelfChecks(teacherUserId: string, now = new Date()) {
  const profile = await prisma.teacherProfile.findUnique({ where: { userId: teacherUserId }, select: { id: true } });
  if (!profile) throw new AppError(403, 'Only teachers can do this.');
  const oldest = lagosDay(new Date(lagosWeekStartOf(now).getTime() - TEACHER_WEEKS * WEEK_MS));
  const rows = await prisma.selfCheck.findMany({
    where: { teacherIds: { has: profile.id }, weekStart: { gte: oldest } },
    orderBy: [{ weekStart: 'desc' }, { confidence: 'asc' }, { createdAt: 'asc' }],
    select: { id: true, weekStart: true, confidence: true, hardest: true, attended: true, user: { select: { name: true } } },
  });
  const weeks = [...new Set(rows.map((row) => row.weekStart))];
  return {
    weeks: weeks.map((weekStart) => ({
      weekStart,
      checks: rows
        .filter((row) => row.weekStart === weekStart)
        .map((row) => ({
          id: row.id,
          name: row.user.name,
          confidence: row.confidence,
          low: row.confidence <= LOW_CONFIDENCE,
          hardest: row.hardest,
          attended: row.attended,
        })),
    })),
  };
}
