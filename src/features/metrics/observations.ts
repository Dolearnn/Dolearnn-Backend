import { PlanPurchaseStatus, Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { classFit } from '../classes/classes.rules';
import { placementsFor } from '../classes/classes.service';
import { learnerSql, learnerWhere } from './learners';

/*
 * The students behind each number. A metric is worked out from a list of
 * observations (one learner did or did not do something, with a value where
 * there is one), so a total, its breakdowns and the list that opens when an
 * admin clicks it can never disagree.
 *
 * Everything is counted as it stood at the end of the period: nothing that
 * happened after `to` is used. That keeps "this week so far" and the same days
 * of last week fair; otherwise last week's sign-ups would have had a week
 * longer to come back.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

export type Period = { from: Date; to: Date };

/** The metrics that can be compared week by week and opened as a list. */
export const COMPARED_KEYS = [
  'newSignups',
  'activated',
  'cameBack',
  'weeklyActive',
  'scoreChange',
  'freeToPro',
  'proRevenue',
  'classAttendance',
  'renewal',
] as const;
export type ComparedKey = (typeof COMPARED_KEYS)[number];

export const DIMENSIONS = ['department', 'class', 'subject', 'source', 'device'] as const;
export type Dimension = (typeof DIMENSIONS)[number];

export type Observation = {
  userId: string;
  /** For rates: did they do it? */
  done?: boolean;
  /** For money and score change. */
  value?: number;
  /** Shown beside the learner's name in the list. */
  note?: string;
  dims: Partial<Record<Dimension, string>>;
};

export type Observations = Record<ComparedKey, Observation[]>;

type CohortRow = { id: string; activated: boolean; days7: bigint; paid30: boolean };
type ActiveRow = { uid: string; subject: string | null };
type ScoreRow = { learner: string; subject: string; first_score: number; latest_score: number };
type RenewalRow = { uid: string; renewed: boolean };

const DEPARTMENT_CLASSES: Record<string, string> = { SCIENCE: 'Science', ARTS: 'Arts', COMMERCIAL: 'Commercial' };

function classLabel(row: { kind: string; department: string | null }) {
  if (row.kind === 'MATHS') return 'Mathematics';
  if (row.kind === 'ENGLISH') return 'English';
  if (row.kind === 'MOCK_REVIEW') return 'Mock review';
  return DEPARTMENT_CLASSES[row.department ?? ''] ?? 'Department class';
}

/** Sign-ups in the period and what each had done by the end of it. */
async function cohortRows({ from, to }: Period) {
  return prisma.$queryRaw<CohortRow[]>(Prisma.sql`
    WITH cohort AS (
      SELECT u."id", u."createdAt" FROM "User" u
      WHERE ${learnerSql} AND u."createdAt" >= ${from} AND u."createdAt" < ${to}
    ),
    q AS (
      SELECT c."id",
             BOOL_OR(a."submittedAt" <= c."createdAt" + INTERVAL '24 hours') AS activated,
             COUNT(DISTINCT DATE(a."submittedAt" + INTERVAL '1 hour')) AS days7
      FROM cohort c
      JOIN "QuizAttempt" a ON a."userId" = c."id"
      WHERE a."status" = 'SUBMITTED' AND NOT a."isReview"
        AND a."submittedAt" < ${to} AND a."submittedAt" <= c."createdAt" + INTERVAL '7 days'
      GROUP BY c."id"
    )
    SELECT c."id", COALESCE(q.activated, false) AS activated, COALESCE(q.days7, 0) AS days7,
           EXISTS (
             SELECT 1 FROM "PlanPurchase" p
             WHERE p."userId" = c."id" AND p."status" = 'PAID'
               AND p."paidAt" < ${to} AND p."paidAt" <= c."createdAt" + INTERVAL '30 days'
           ) AS paid30
    FROM cohort c LEFT JOIN q ON q."id" = c."id"
  `);
}

/** Learners with a quiz, mock, Daily or Arena game in [from, to), by subject. Arena games are quiz attempts. */
async function activeRows({ from, to }: Period) {
  return prisma.$queryRaw<ActiveRow[]>(Prisma.sql`
    WITH act AS (
      SELECT a."userId" AS uid, CASE WHEN a."isUtme" THEN 'UTME mock' ELSE s."name" END AS subject
      FROM "QuizAttempt" a JOIN "Subject" s ON s."id" = a."subjectId"
      WHERE a."status" = 'SUBMITTED' AND a."submittedAt" >= ${from} AND a."submittedAt" < ${to}
      UNION
      SELECT d."userId", NULL FROM "DailyEntry" d
      WHERE d."userId" IS NOT NULL AND d."finishedAt" >= ${from} AND d."finishedAt" < ${to}
    )
    SELECT act.uid, act.subject FROM act JOIN "User" u ON u."id" = act.uid WHERE ${learnerSql}
  `);
}

export async function activeLearnerCount(from: Date, to: Date) {
  return new Set((await activeRows({ from, to })).map((row) => row.uid)).size;
}

/** First and latest score per learner and subject, where the latest is in the period. */
async function scoreRows({ from, to }: Period) {
  return prisma.$queryRaw<ScoreRow[]>(Prisma.sql`
    WITH ranked AS (
      SELECT a."userId" AS learner, a."subjectId", a."scorePercent", a."submittedAt",
             ROW_NUMBER() OVER w AS rn_first,
             ROW_NUMBER() OVER (PARTITION BY a."userId", a."subjectId" ORDER BY a."submittedAt" DESC) AS rn_last,
             COUNT(*) OVER (PARTITION BY a."userId", a."subjectId") AS cnt
      FROM "QuizAttempt" a
      JOIN "User" u ON u."id" = a."userId"
      WHERE ${learnerSql}
        AND a."status" = 'SUBMITTED' AND a."scorePercent" IS NOT NULL AND a."submittedAt" < ${to}
        AND NOT a."isReview" AND a."retakeOfAttemptId" IS NULL
      WINDOW w AS (PARTITION BY a."userId", a."subjectId" ORDER BY a."submittedAt" ASC)
    )
    SELECT r.learner, s."name" AS subject,
           MAX(r."scorePercent") FILTER (WHERE rn_first = 1)::float8 AS first_score,
           MAX(r."scorePercent") FILTER (WHERE rn_last = 1)::float8 AS latest_score
    FROM ranked r JOIN "Subject" s ON s."id" = r."subjectId"
    WHERE cnt >= 2
    GROUP BY r.learner, s."id", s."name"
    HAVING MAX(r."submittedAt") >= ${from}
  `);
}

/**
 * When the time from payment `p` really ran out: free days from an invite that
 * were waiting behind it come first, so the learner has no reason to renew yet.
 */
export const paidEndSql = Prisma.sql`COALESCE(
  (SELECT MAX(b."endsAt") FROM "ProBonus" b
   WHERE b."userId" = p."userId" AND b."cancelledAt" IS NULL AND b."startsAt" >= p."endsAt" AND b."createdAt" < p."endsAt"),
  p."endsAt")`;

/**
 * Pro payments whose 7 days to renew ran out in the period (their time ended
 * up to a week before). Counting an ending only once its 7 days are over means
 * every payment in the rate has had the same chance to renew.
 */
async function renewalRows({ from, to }: Period) {
  return prisma.$queryRaw<RenewalRow[]>(Prisma.sql`
    SELECT p."userId" AS uid,
           EXISTS (
             SELECT 1 FROM "PlanPurchase" nx
             WHERE nx."userId" = p."userId" AND nx."id" <> p."id"
               AND nx."status" = 'PAID' AND nx."refundedAt" IS NULL
               AND nx."paidAt" > p."paidAt" AND nx."paidAt" <= ${paidEndSql} + INTERVAL '7 days'
           ) AS renewed
    FROM "PlanPurchase" p
    JOIN "User" u ON u."id" = p."userId"
    WHERE ${learnerSql} AND p."status" = 'PAID' AND p."refundedAt" IS NULL
      AND ${paidEndSql} + INTERVAL '7 days' >= ${from} AND ${paidEndSql} + INTERVAL '7 days' < ${to}
  `);
}

/**
 * One row per seat: a paying learner (Pro when the class started; not free days from an invite) placed in a
 * published class that was not cancelled. Placement uses today's practice
 * results, as the class pages do.
 */
export async function classSeats({ from, to }: Period) {
  const classes = await prisma.liveClass.findMany({
    where: { published: true, cancelledAt: null, startsAt: { gte: from, lt: to } },
    select: {
      kind: true,
      department: true,
      subjectName: true,
      startsAt: true,
      durationMins: true,
      attendance: { where: { joinedAt: { lt: to } }, select: { userId: true } },
    },
    orderBy: { startsAt: 'asc' },
  });
  if (classes.length === 0) return { seats: [], held: 0, joins: 0 };

  const purchases = await prisma.planPurchase.findMany({
    where: {
      status: PlanPurchaseStatus.PAID,
      refundedAt: null,
      startsAt: { lte: classes[classes.length - 1].startsAt },
      endsAt: { gt: classes[0].startsAt },
      user: learnerWhere,
    },
    select: { userId: true, startsAt: true, endsAt: true },
  });
  const users = await prisma.user.findMany({
    where: { id: { in: [...new Set(purchases.map((purchase) => purchase.userId))] } },
    select: { id: true, learnerProfile: { select: { department: true } } },
  });
  const placements = await placementsFor(users);

  const seats: Array<{ userId: string; joined: boolean; label: string; subject: string; startsAt: Date; endsAt: Date }> = [];
  let joins = 0;
  for (const row of classes) {
    const endsAt = new Date(row.startsAt.getTime() + row.durationMins * 60 * 1000);
    const attended = new Set(row.attendance.map((entry) => entry.userId));
    joins += attended.size;
    const proThen = new Set(
      purchases
        .filter((purchase) => purchase.startsAt! <= row.startsAt && purchase.endsAt! > row.startsAt)
        .map((purchase) => purchase.userId),
    );
    for (const userId of proThen) {
      const placement = placements.get(userId);
      if (!placement || classFit(row, placement) !== 'PLACED') continue;
      seats.push({ userId, joined: attended.has(userId), label: classLabel(row), subject: row.subjectName, startsAt: row.startsAt, endsAt });
    }
  }
  return { seats, held: classes.length, joins };
}

/** Every observation behind the compared metrics for one period. */
export async function loadObservations(period: Period) {
  const [cohort, active, scores, payments, renewals, attendance] = await Promise.all([
    cohortRows(period),
    activeRows({ from: new Date(period.to.getTime() - 7 * DAY_MS), to: period.to }),
    scoreRows(period),
    // Payments and the refunds made in the period (reversals are negative).
    prisma.planPurchase.findMany({
      where: {
        status: { in: [PlanPurchaseStatus.PAID, PlanPurchaseStatus.REVERSAL] },
        paidAt: { gte: period.from, lt: period.to },
        user: learnerWhere,
      },
      select: { userId: true, amount: true },
    }),
    renewalRows(period),
    classSeats(period),
  ]);

  const ids = new Set([
    ...cohort.map((row) => row.id),
    ...active.map((row) => row.uid),
    ...scores.map((row) => row.learner),
    ...payments.map((row) => row.userId),
    ...renewals.map((row) => row.uid),
    ...attendance.seats.map((row) => row.userId),
  ]);
  const people = await prisma.user.findMany({
    where: { id: { in: [...ids] } },
    select: { id: true, signupSource: true, signupDevice: true, learnerProfile: { select: { department: true } } },
  });
  const dimsOf = new Map(
    people.map((user) => [
      user.id,
      {
        ...(user.learnerProfile?.department ? { department: user.learnerProfile.department } : {}),
        ...(user.signupSource ? { source: user.signupSource } : {}),
        ...(user.signupDevice && user.signupDevice !== 'unknown' ? { device: user.signupDevice } : {}),
      },
    ]),
  );
  const about = (userId: string, extra: Observation['dims'] = {}) => ({ ...dimsOf.get(userId), ...extra });

  const activated = cohort.filter((row) => row.activated);
  const observations: Observations = {
    newSignups: cohort.map((row) => ({ userId: row.id, dims: about(row.id) })),
    activated: cohort.map((row) => ({ userId: row.id, done: row.activated, dims: about(row.id) })),
    cameBack: activated.map((row) => ({ userId: row.id, done: Number(row.days7) >= 2, dims: about(row.id) })),
    freeToPro: activated.map((row) => ({ userId: row.id, done: row.paid30, dims: about(row.id) })),
    weeklyActive: active.map((row) => ({
      userId: row.uid,
      note: row.subject ?? 'Daily quiz',
      dims: about(row.uid, row.subject ? { subject: row.subject } : {}),
    })),
    scoreChange: scores.map((row) => ({
      userId: row.learner,
      value: row.latest_score - row.first_score,
      note: `${row.subject}: ${row.first_score}% to ${row.latest_score}%`,
      dims: about(row.learner, { subject: row.subject }),
    })),
    proRevenue: payments.map((row) => ({ userId: row.userId, value: row.amount, dims: about(row.userId) })),
    renewal: renewals.map((row) => ({ userId: row.uid, done: row.renewed, dims: about(row.uid) })),
    classAttendance: attendance.seats.map((row) => ({
      userId: row.userId,
      done: row.joined,
      note: row.label,
      dims: about(row.userId, { class: row.label, subject: row.subject }),
    })),
  };
  return { observations, classes: { held: attendance.held, joins: attendance.joins } };
}

/** Sign-ups in the period grouped by where they came from, with what they did next. */
export async function cohortFigures(period: Period) {
  const rows = await cohortRows(period);
  const users = await prisma.user.findMany({
    where: { ...learnerWhere, createdAt: { gte: period.from, lt: period.to } },
    select: { id: true, signupSource: true },
  });
  const sourceOf = new Map(users.map((user) => [user.id, user.signupSource ?? 'unknown']));
  const groups = new Map<string, { source: string; signups: number; activated: number; cameBack: number; paid: number }>();
  const total = { signups: 0, activated: 0, cameBack: 0, paid: 0 };
  for (const row of rows) {
    const source = sourceOf.get(row.id) ?? 'unknown';
    const group = groups.get(source) ?? { source, signups: 0, activated: 0, cameBack: 0, paid: 0 };
    for (const target of [group, total]) {
      target.signups += 1;
      if (row.activated) target.activated += 1;
      if (row.activated && Number(row.days7) >= 2) target.cameBack += 1;
      if (row.activated && row.paid30) target.paid += 1;
    }
    groups.set(source, group);
  }
  return { ...total, bySource: [...groups.values()].sort((a, b) => b.signups - a.signups) };
}
