import { PlanPurchaseStatus, Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { eventAction, ProductEvent } from '../metrics/events';
import { learnerSql, learnerWhere } from '../metrics/learners';
import { classSeats } from '../metrics/observations';
import { WEAK_TOPIC_BELOW_PERCENT } from '../quiz/quiz-diagnosis';

/*
 * Who needs attention right now, and why. Read-only: watch.service.ts turns
 * what is found here into flags. Staff, teachers, test accounts and accounts
 * that are not active are never found.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

export const FLAG_TYPES = [
  'LOCKED_OUT',
  'PRO_ENDING',
  'MISSED_CLASS',
  'SCORE_DROP',
  'INACTIVE',
  'STUCK',
  'FREE_LIMIT',
] as const;
export type FlagType = (typeof FLAG_TYPES)[number];

export type WatchThresholds = {
  inactiveDays: number;
  failedSignIns: number;
  missedClasses: number;
  scoreDropPoints: number;
  stuckWeeks: number;
  proEndingDays: number;
  freeLimitDays: number;
};

/** `fresh` is false for a reason too old to start a new flag, though it keeps one that is already up. */
export type Found = { userId: string; type: FlagType; detail: string; fresh: boolean };

/**
 * A learner who has been away longer than this is not newly listed: they left
 * before anyone was watching, and would bury the ones who can still be reached.
 */
export const NEW_INACTIVE_LIMIT_DAYS = 30;
const CLASS_WINDOW_DAYS = 45;
const SCORE_WINDOW_DAYS = 14;
// One quiz is too little to say a score dropped, or a topic is weak.
const MIN_QUIZZES = 2;
const MIN_TOPIC_QUESTIONS = 3;
const STUCK_LOOK_BACK_DAYS = 60;

const daysBefore = (now: Date, days: number) => new Date(now.getTime() - days * DAY_MS);

export function lagosDay(date: Date) {
  return date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'Africa/Lagos' });
}

const activeLearner = Prisma.sql`${learnerSql} AND u."status" = 'ACTIVE'`;

async function inactive(limits: WatchThresholds, now: Date): Promise<Found[]> {
  const rows = await prisma.$queryRaw<Array<{ id: string; createdAt: Date; last: Date | null }>>(Prisma.sql`
    SELECT * FROM (
      SELECT u."id", u."createdAt",
             GREATEST(
               (SELECT MAX(a."submittedAt") FROM "QuizAttempt" a WHERE a."userId" = u."id" AND a."status" = 'SUBMITTED'),
               (SELECT MAX(d."finishedAt") FROM "DailyEntry" d WHERE d."userId" = u."id")
             ) AS last
      FROM "User" u WHERE ${activeLearner}
    ) t
    WHERE COALESCE(t.last, t."createdAt") <= ${daysBefore(now, limits.inactiveDays)}
  `);
  const oldest = daysBefore(now, NEW_INACTIVE_LIMIT_DAYS);
  return rows.map((row) => ({
    userId: row.id,
    type: 'INACTIVE',
    detail: row.last ? `Last practised on ${lagosDay(row.last)}` : `Has not practised since signing up on ${lagosDay(row.createdAt)}`,
    fresh: (row.last ?? row.createdAt) >= oldest,
  }));
}

async function lockedOut(limits: WatchThresholds): Promise<Found[]> {
  const rows = await prisma.user.findMany({
    where: { ...learnerWhere, status: 'ACTIVE', failedSignIns: { gte: limits.failedSignIns } },
    select: { id: true, failedSignIns: true },
  });
  return rows.map((row) => ({
    userId: row.id,
    type: 'LOCKED_OUT',
    detail: `Wrong password ${row.failedSignIns} times in a row`,
    fresh: true,
  }));
}

/** The last classes a Pro learner was placed in, all missed. */
async function missedClasses(limits: WatchThresholds, now: Date): Promise<Found[]> {
  const { seats } = await classSeats({ from: daysBefore(now, CLASS_WINDOW_DAYS), to: now });
  const byLearner = new Map<string, typeof seats>();
  for (const seat of seats) {
    if (seat.endsAt > now) continue;
    byLearner.set(seat.userId, [...(byLearner.get(seat.userId) ?? []), seat]);
  }
  const found: Found[] = [];
  for (const [userId, own] of byLearner) {
    // Seats come in class order, so the missed run is counted from the end.
    let run = 0;
    while (run < own.length && !own[own.length - 1 - run].joined) run += 1;
    if (run < limits.missedClasses) continue;
    const names = own.slice(-limits.missedClasses).map((seat) => `${seat.label} on ${lagosDay(seat.startsAt)}`);
    found.push({
      userId,
      type: 'MISSED_CLASS',
      detail: `Missed ${run} ${run === 1 ? 'class' : 'classes'} in a row${run > names.length ? ', most recently' : ':'} ${names.join(', ')}`,
      fresh: true,
    });
  }
  return found;
}

/** A subject's average over the last 2 weeks against the 2 weeks before. */
async function scoreDrops(limits: WatchThresholds, now: Date): Promise<Found[]> {
  const middle = daysBefore(now, SCORE_WINDOW_DAYS);
  const rows = await prisma.$queryRaw<Array<{ uid: string; subject: string; before: number; after: number }>>(Prisma.sql`
    SELECT * FROM (
      SELECT a."userId" AS uid, s."name" AS subject,
             AVG(a."scorePercent") FILTER (WHERE a."submittedAt" < ${middle})::float8 AS before,
             AVG(a."scorePercent") FILTER (WHERE a."submittedAt" >= ${middle})::float8 AS after,
             COUNT(*) FILTER (WHERE a."submittedAt" < ${middle}) AS n_before,
             COUNT(*) FILTER (WHERE a."submittedAt" >= ${middle}) AS n_after
      FROM "QuizAttempt" a
      JOIN "User" u ON u."id" = a."userId"
      JOIN "Subject" s ON s."id" = a."subjectId"
      WHERE ${activeLearner} AND a."status" = 'SUBMITTED' AND a."scorePercent" IS NOT NULL
        AND NOT a."isReview" AND NOT a."isUtme" AND a."retakeOfAttemptId" IS NULL
        AND a."submittedAt" >= ${daysBefore(now, SCORE_WINDOW_DAYS * 2)} AND a."submittedAt" <= ${now}
      GROUP BY a."userId", s."id", s."name"
    ) t
    WHERE t.n_before >= ${MIN_QUIZZES} AND t.n_after >= ${MIN_QUIZZES}
      AND t.before - t.after >= ${limits.scoreDropPoints}
    ORDER BY t.before - t.after DESC
  `);
  // The biggest drop speaks for the learner.
  return firstEach(rows).map((row) => ({
    userId: row.uid,
    type: 'SCORE_DROP',
    detail: `${row.subject} fell from ${Math.round(row.before)}% to ${Math.round(row.after)}% in 2 weeks`,
    fresh: true,
  }));
}

/** A topic that was weak before the last N weeks and, with more practice, still is. */
async function stuckTopics(limits: WatchThresholds, now: Date): Promise<Found[]> {
  const since = daysBefore(now, limits.stuckWeeks * 7);
  const from = new Date(Math.min(daysBefore(now, STUCK_LOOK_BACK_DAYS).getTime(), since.getTime() - 28 * DAY_MS));
  const rows = await prisma.$queryRaw<Array<{ uid: string; topic: string; subject: string; first: Date; pct: number }>>(Prisma.sql`
    WITH answers AS (
      SELECT a."userId" AS uid, a."submittedAt" AS at, b->>'topicId' AS topic_id,
             (b->>'attempted')::int AS attempted, (b->>'correct')::int AS correct
      FROM "QuizAttempt" a
      JOIN "User" u ON u."id" = a."userId"
      CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(a."topicBreakdown") = 'array' THEN a."topicBreakdown" ELSE '[]'::jsonb END
      ) b
      WHERE ${activeLearner} AND a."status" = 'SUBMITTED' AND NOT a."isReview"
        AND a."submittedAt" >= ${from} AND a."submittedAt" <= ${now}
    ),
    topics AS (
      SELECT uid, topic_id, MIN(at) AS first,
             SUM(attempted) FILTER (WHERE at < ${since}) AS n_before,
             SUM(correct) FILTER (WHERE at < ${since}) AS c_before,
             SUM(attempted) FILTER (WHERE at >= ${since}) AS n_after,
             SUM(correct) FILTER (WHERE at >= ${since}) AS c_after
      FROM answers GROUP BY uid, topic_id
    )
    SELECT x.uid, t."name" AS topic, s."name" AS subject, x.first, (x.c_after * 100.0 / x.n_after)::float8 AS pct
    FROM topics x
    JOIN "Topic" t ON t."id" = x.topic_id
    JOIN "Subject" s ON s."id" = t."subjectId"
    WHERE x.n_before >= ${MIN_TOPIC_QUESTIONS} AND x.n_after >= ${MIN_TOPIC_QUESTIONS}
      AND x.c_before * 100.0 / x.n_before < ${WEAK_TOPIC_BELOW_PERCENT}
      AND x.c_after * 100.0 / x.n_after < ${WEAK_TOPIC_BELOW_PERCENT}
    ORDER BY pct ASC, t."name" ASC
  `);
  return firstEach(rows).map((row) => ({
    userId: row.uid,
    type: 'STUCK',
    detail: `${row.topic} (${row.subject}) has been weak since ${lagosDay(row.first)}, now ${Math.round(row.pct)}%`,
    fresh: true,
  }));
}

/** When each payer's time runs out, queued renewals and free days from invites included. */
export async function paidUntil() {
  const rows = await prisma.planPurchase.groupBy({
    by: ['userId'],
    where: { status: PlanPurchaseStatus.PAID, refundedAt: null, user: { ...learnerWhere, status: 'ACTIVE' } },
    _max: { endsAt: true },
  });
  const free = await prisma.proBonus.groupBy({
    by: ['userId'],
    where: { cancelledAt: null, userId: { in: rows.map((row) => row.userId) } },
    _max: { endsAt: true },
  });
  const freeUntil = new Map(free.map((row) => [row.userId, row._max.endsAt]));
  return new Map(
    rows.flatMap((row) => {
      const ends = [row._max.endsAt, freeUntil.get(row.userId)].flatMap((end) => (end ? [end.getTime()] : []));
      return row._max.endsAt ? [[row.userId, new Date(Math.max(...ends))] as const] : [];
    }),
  );
}

function proEnding(limits: WatchThresholds, now: Date, paid: Map<string, Date>): Found[] {
  const until = new Date(now.getTime() + limits.proEndingDays * DAY_MS);
  return [...paid]
    .filter(([, end]) => end > now && end <= until)
    .map(([userId, end]) => ({ userId, type: 'PRO_ENDING', detail: `Pro ends on ${lagosDay(end)}`, fresh: true }));
}

/** Free learners stopped by the limit on several different days in a week: ten taps in one evening count once. */
async function freeLimit(limits: WatchThresholds, now: Date, paid: Map<string, Date>): Promise<Found[]> {
  const rows = await prisma.$queryRaw<Array<{ uid: string; days: bigint }>>(Prisma.sql`
    SELECT l."actorUserId" AS uid, COUNT(DISTINCT DATE(l."createdAt" + INTERVAL '1 hour')) AS days
    FROM "AuditLog" l JOIN "User" u ON u."id" = l."actorUserId"
    WHERE ${activeLearner} AND l."action" = ${eventAction(ProductEvent.FREE_LIMIT_HIT)}
      AND l."createdAt" > ${daysBefore(now, 7)} AND l."createdAt" <= ${now}
    GROUP BY l."actorUserId"
    HAVING COUNT(DISTINCT DATE(l."createdAt" + INTERVAL '1 hour')) >= ${limits.freeLimitDays}
  `);
  return rows
    .filter((row) => !((paid.get(row.uid) ?? now) > now))
    .map((row) => ({
      userId: row.uid,
      type: 'FREE_LIMIT',
      detail: `Reached the free limit on ${Number(row.days)} ${Number(row.days) === 1 ? 'day' : 'days'} this week`,
      fresh: true,
    }));
}

function firstEach<T extends { uid: string }>(rows: T[]) {
  const seen = new Set<string>();
  return rows.filter((row) => !seen.has(row.uid) && seen.add(row.uid));
}

export async function findStudentsToWatch(limits: WatchThresholds, now: Date) {
  const paid = await paidUntil();
  const found = [
    ...(await Promise.all([inactive(limits, now), lockedOut(limits), missedClasses(limits, now)])).flat(),
    ...(await Promise.all([scoreDrops(limits, now), stuckTopics(limits, now), freeLimit(limits, now, paid)])).flat(),
    ...proEnding(limits, now, paid),
  ];
  return { found, paid };
}
