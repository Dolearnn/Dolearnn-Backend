import { PlanPurchaseStatus, Prisma, Role } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { createTtlCache } from '../../lib/ttl-cache';
import { classFit } from '../classes/classes.rules';
import { placementsFor } from '../classes/classes.service';

/*
 * The one place admin numbers are defined (Launch and Growth Plan, section 7).
 * Overview, Insights, the sign-up funnel, the payments page and the Monday
 * email all read from here, so a word like "learner" or "came back" means the
 * same everywhere.
 *
 * Rules for every number: Lagos time (UTC+1, no daylight saving); only learner
 * accounts (role STUDENT, or PARENT from before single accounts), never staff,
 * teachers or accounts marked isTest; page views never count as activity.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const LAGOS_OFFSET_MS = 60 * 60 * 1000;
const METRICS_TTL_MS = 60 * 1000;

export const LEARNER_ROLES = [Role.STUDENT, Role.PARENT];

/** Prisma filter for "a learner" (see the rules above). */
export const learnerWhere: Prisma.UserWhereInput = { role: { in: LEARNER_ROLES }, isTest: false };

/** The same rule in SQL, for a "User" row aliased u. */
export const learnerSql = Prisma.sql`u."role" IN ('STUDENT', 'PARENT') AND NOT u."isTest"`;

export type MetricKey =
  | 'learners'
  | 'newSignups'
  | 'activated'
  | 'cameBack'
  | 'weeklyActive'
  | 'activeLearners'
  | 'scoreChange'
  | 'retakeChange'
  | 'freeToPro'
  | 'proRevenue'
  | 'classAttendance'
  | 'renewal'
  | 'failedActions';

export type MetricUnit = 'count' | 'percent' | 'points' | 'naira';

export type MetricDefinition = { key: MetricKey; label: string; unit: MetricUnit; definition: string };

export const METRIC_DEFINITIONS: MetricDefinition[] = [
  {
    key: 'learners',
    label: 'Learners',
    unit: 'count',
    definition: 'Learner accounts created up to the end of the period. Staff, teachers and test accounts are left out.',
  },
  {
    key: 'newSignups',
    label: 'New sign-ups',
    unit: 'count',
    definition: 'Learners whose account was created in the period, grouped by where they came from.',
  },
  {
    key: 'activated',
    label: 'Activated',
    unit: 'percent',
    definition: 'Of the period’s new sign-ups, the share who finished a quiz (not a review) within 24 hours of signing up.',
  },
  {
    key: 'cameBack',
    label: 'Came back',
    unit: 'percent',
    definition:
      'Of the period’s activated sign-ups, the share who finished a quiz on a second Lagos day within 7 days of signing up.',
  },
  {
    key: 'weeklyActive',
    label: 'Weekly active learners',
    unit: 'count',
    definition: 'Learners who finished a quiz, mock, Daily or Arena game in the 7 days up to the end of the period. Page views do not count.',
  },
  {
    key: 'activeLearners',
    label: 'Active in the period',
    unit: 'count',
    definition: 'Learners who finished a quiz, mock, Daily or Arena game during the period. Page views do not count.',
  },
  {
    key: 'scoreChange',
    label: 'Score change',
    unit: 'points',
    definition:
      'For each learner and subject with two or more quizzes (not reviews or retakes) and the latest one in the period: latest score minus first score, averaged.',
  },
  {
    key: 'retakeChange',
    label: 'Retake gain',
    unit: 'points',
    definition: 'Targeted retakes finished in the period: score on the retaken topics minus the score on the same topics before, averaged.',
  },
  {
    key: 'freeToPro',
    label: 'Free to Pro',
    unit: 'percent',
    definition: 'Of the period’s activated sign-ups, the share who paid for Pro within 30 days of signing up.',
  },
  {
    key: 'proRevenue',
    label: 'Pro revenue',
    unit: 'naira',
    definition: 'Verified Pro payments received in the period, less refunds made in it. Tutoring money is never included.',
  },
  {
    key: 'classAttendance',
    label: 'Class attendance',
    unit: 'percent',
    definition:
      'Live classes held in the period: seats joined out of seats scheduled, where a seat is a Pro learner placed in that class (their department class, their weaker core subject, the mock review).',
  },
  {
    key: 'renewal',
    label: 'Renewal',
    unit: 'percent',
    definition:
      'Pro payments whose time ended in the period: the share paid again before the end or within 7 days after it. Endings less than 7 days old and not yet renewed wait.',
  },
  {
    key: 'failedActions',
    label: 'Failed actions',
    unit: 'count',
    definition: 'Actions in the Activity log that ended in an error, grouped by action and reason.',
  },
];

// ---------------------------------------------------------------------------
// Periods
// ---------------------------------------------------------------------------

export type Period = { from: Date; to: Date };
export const PERIOD_KINDS = ['week', 'month'] as const;
export type PeriodKind = (typeof PERIOD_KINDS)[number];

/** Midnight at the start of `date`'s Lagos day, as a UTC instant. */
function lagosMidnight(date: Date) {
  const lagos = new Date(date.getTime() + LAGOS_OFFSET_MS);
  return new Date(Date.UTC(lagos.getUTCFullYear(), lagos.getUTCMonth(), lagos.getUTCDate()) - LAGOS_OFFSET_MS);
}

export function lagosWeekStartOf(date: Date) {
  const midnight = lagosMidnight(date);
  const weekday = new Date(midnight.getTime() + LAGOS_OFFSET_MS).getUTCDay();
  return new Date(midnight.getTime() - ((weekday + 6) % 7) * DAY_MS);
}

function lagosMonthStartOf(date: Date, monthsBack = 0) {
  const lagos = new Date(date.getTime() + LAGOS_OFFSET_MS);
  return new Date(Date.UTC(lagos.getUTCFullYear(), lagos.getUTCMonth() - monthsBack, 1) - LAGOS_OFFSET_MS);
}

/**
 * This week (or month) so far, and the same span of the one before: on a
 * Wednesday afternoon, Monday to Wednesday afternoon of both weeks.
 */
export function periodsFor(kind: PeriodKind, now = new Date()): { current: Period; previous: Period } {
  if (kind === 'week') {
    const from = lagosWeekStartOf(now);
    return {
      current: { from, to: now },
      previous: { from: new Date(from.getTime() - 7 * DAY_MS), to: new Date(now.getTime() - 7 * DAY_MS) },
    };
  }
  const from = lagosMonthStartOf(now);
  const previousFrom = lagosMonthStartOf(now, 1);
  const previousTo = new Date(Math.min(previousFrom.getTime() + (now.getTime() - from.getTime()), from.getTime()));
  return { current: { from, to: now }, previous: { from: previousFrom, to: previousTo } };
}

// ---------------------------------------------------------------------------
// Values
// ---------------------------------------------------------------------------

export type MetricValue = {
  value: number | null;
  /** For rates: how many of how many. For averages: how many learners or retakes behind it. */
  numerator?: number;
  denominator?: number;
};

const n = (value: unknown) => (value === null || value === undefined ? 0 : Number(value));
const rate = (numerator: number, denominator: number): MetricValue => ({
  value: denominator === 0 ? null : Math.round((numerator / denominator) * 1000) / 10,
  numerator,
  denominator,
});
const round1 = (value: number | null) => (value === null ? null : Math.round(value * 10) / 10);

type CohortRow = { source: string; signups: bigint; activated: bigint; came_back: bigint; paid: bigint };

/** Sign-ups in the period and what they did next: activated, came back, paid. */
export async function cohortFigures({ from, to }: Period) {
  const rows = await prisma.$queryRaw<CohortRow[]>(Prisma.sql`
    WITH cohort AS (
      SELECT u."id", u."createdAt", COALESCE(u."signupSource", 'unknown') AS source
      FROM "User" u
      WHERE ${learnerSql} AND u."createdAt" >= ${from} AND u."createdAt" < ${to}
    ),
    q AS (
      SELECT a."userId", a."submittedAt"
      FROM "QuizAttempt" a
      JOIN cohort c ON c."id" = a."userId"
      WHERE a."status" = 'SUBMITTED' AND a."submittedAt" IS NOT NULL AND NOT a."isReview"
    ),
    per AS (
      SELECT c."id", c.source,
             EXISTS (
               SELECT 1 FROM q WHERE q."userId" = c."id" AND q."submittedAt" <= c."createdAt" + INTERVAL '24 hours'
             ) AS activated,
             (
               SELECT COUNT(DISTINCT DATE(q."submittedAt" + INTERVAL '1 hour'))
               FROM q WHERE q."userId" = c."id" AND q."submittedAt" <= c."createdAt" + INTERVAL '7 days'
             ) AS days7,
             EXISTS (
               SELECT 1 FROM "PlanPurchase" p
               WHERE p."userId" = c."id" AND p."status" = 'PAID' AND p."paidAt" <= c."createdAt" + INTERVAL '30 days'
             ) AS paid30
      FROM cohort c
    )
    SELECT source,
           COUNT(*) AS signups,
           COUNT(*) FILTER (WHERE activated) AS activated,
           COUNT(*) FILTER (WHERE activated AND days7 >= 2) AS came_back,
           COUNT(*) FILTER (WHERE activated AND paid30) AS paid
    FROM per
    GROUP BY source
    ORDER BY COUNT(*) DESC
  `);
  const bySource = rows.map((row) => ({
    source: row.source,
    signups: n(row.signups),
    activated: n(row.activated),
    cameBack: n(row.came_back),
    paid: n(row.paid),
  }));
  const total = (key: 'signups' | 'activated' | 'cameBack' | 'paid') => bySource.reduce((sum, row) => sum + row[key], 0);
  return {
    signups: total('signups'),
    activated: total('activated'),
    cameBack: total('cameBack'),
    paid: total('paid'),
    bySource,
  };
}

/** Learners with a quiz, mock, Daily or Arena game in [from, to). Arena games are quiz attempts. */
async function activeLearnerCount(from: Date, to: Date) {
  const rows = await prisma.$queryRaw<Array<{ active: bigint }>>(Prisma.sql`
    WITH act AS (
      SELECT a."userId" AS uid FROM "QuizAttempt" a
      WHERE a."status" = 'SUBMITTED' AND a."submittedAt" >= ${from} AND a."submittedAt" < ${to}
      UNION
      SELECT d."userId" FROM "DailyEntry" d
      WHERE d."userId" IS NOT NULL AND d."finishedAt" >= ${from} AND d."finishedAt" < ${to}
    )
    SELECT COUNT(*) AS active FROM act JOIN "User" u ON u."id" = act.uid WHERE ${learnerSql}
  `);
  return n(rows[0]?.active);
}

type ScoreRow = { pairs: bigint; improved: bigint; avg_first: number | null; avg_latest: number | null };
type RetakeRow = { retakes: bigint; improved: bigint; avg_before: number | null; avg_after: number | null };

async function scoreFigures({ from, to }: Period) {
  const [scores, retakes] = await Promise.all([
    prisma.$queryRaw<ScoreRow[]>(Prisma.sql`
      WITH s AS (
        SELECT a."userId" AS learner, a."subjectId", a."scorePercent", a."submittedAt"
        FROM "QuizAttempt" a
        JOIN "User" u ON u."id" = a."userId"
        WHERE ${learnerSql}
          AND a."status" = 'SUBMITTED' AND a."scorePercent" IS NOT NULL AND a."submittedAt" < ${to}
          AND NOT a."isReview" AND a."retakeOfAttemptId" IS NULL
      ),
      ranked AS (
        SELECT learner, "subjectId", "scorePercent", "submittedAt",
               ROW_NUMBER() OVER (PARTITION BY learner, "subjectId" ORDER BY "submittedAt" ASC) AS rn_first,
               ROW_NUMBER() OVER (PARTITION BY learner, "subjectId" ORDER BY "submittedAt" DESC) AS rn_last,
               COUNT(*) OVER (PARTITION BY learner, "subjectId") AS cnt
        FROM s
      ),
      pairs AS (
        SELECT MAX("scorePercent") FILTER (WHERE rn_first = 1) AS first_score,
               MAX("scorePercent") FILTER (WHERE rn_last = 1) AS latest_score,
               MAX("submittedAt") AS latest_at
        FROM ranked
        WHERE cnt >= 2
        GROUP BY learner, "subjectId"
      )
      SELECT COUNT(*) AS pairs,
             COUNT(*) FILTER (WHERE latest_score > first_score) AS improved,
             AVG(first_score)::float8 AS avg_first,
             AVG(latest_score)::float8 AS avg_latest
      FROM pairs
      WHERE latest_at >= ${from}
    `),
    prisma.$queryRaw<RetakeRow[]>(Prisma.sql`
      WITH rt AS (
        SELECT r."id", r."topicBreakdown" AS after_b, o."topicBreakdown" AS before_b
        FROM "QuizAttempt" r
        JOIN "QuizAttempt" o ON o."id" = r."retakeOfAttemptId"
        JOIN "User" u ON u."id" = r."userId"
        WHERE ${learnerSql}
          AND r."status" = 'SUBMITTED' AND o."status" = 'SUBMITTED'
          AND r."submittedAt" >= ${from} AND r."submittedAt" < ${to}
          AND r."topicBreakdown" IS NOT NULL AND o."topicBreakdown" IS NOT NULL
      ),
      per AS (
        SELECT rt."id",
               SUM((b->>'correct')::int)::float8 * 100 / NULLIF(SUM((b->>'attempted')::int), 0) AS before_pct,
               SUM((a->>'correct')::int)::float8 * 100 / NULLIF(SUM((a->>'attempted')::int), 0) AS after_pct
        FROM rt
        CROSS JOIN LATERAL jsonb_array_elements(rt.after_b) a
        JOIN LATERAL jsonb_array_elements(rt.before_b) b ON b->>'topicId' = a->>'topicId'
        GROUP BY rt."id"
      )
      SELECT COUNT(*) AS retakes,
             COUNT(*) FILTER (WHERE after_pct > before_pct) AS improved,
             AVG(before_pct)::float8 AS avg_before,
             AVG(after_pct)::float8 AS avg_after
      FROM per
      WHERE before_pct IS NOT NULL AND after_pct IS NOT NULL
    `),
  ]);
  const score = scores[0];
  const retake = retakes[0];
  const avgFirst = score?.avg_first ?? null;
  const avgLatest = score?.avg_latest ?? null;
  const before = retake?.avg_before ?? null;
  const after = retake?.avg_after ?? null;
  return {
    scoreChange: {
      value: avgFirst === null || avgLatest === null ? null : round1(avgLatest - avgFirst),
      numerator: n(score?.improved),
      denominator: n(score?.pairs),
    },
    scoreDetail: { averageFirst: round1(avgFirst), averageLatest: round1(avgLatest), improved: n(score?.improved), pairs: n(score?.pairs) },
    retakeChange: {
      value: before === null || after === null ? null : round1(after - before),
      numerator: n(retake?.improved),
      denominator: n(retake?.retakes),
    },
    retakeDetail: { averageBefore: round1(before), averageAfter: round1(after), improved: n(retake?.improved), retakes: n(retake?.retakes) },
  };
}

/** Pro payments received in the period, less refunds made in it. Same rule as the payments page. */
export async function proRevenue({ from, to }: Period, extra: Prisma.PlanPurchaseWhereInput = {}) {
  const result = await prisma.planPurchase.aggregate({
    where: {
      ...extra,
      status: { in: [PlanPurchaseStatus.PAID, PlanPurchaseStatus.REVERSAL] },
      paidAt: { gte: from, lt: to },
      user: { ...learnerWhere, ...((extra.user as Prisma.UserWhereInput | undefined) ?? {}) },
    },
    _sum: { amount: true },
  });
  const payments = await prisma.planPurchase.count({
    where: { ...extra, status: PlanPurchaseStatus.PAID, paidAt: { gte: from, lt: to }, user: learnerWhere },
  });
  return { amount: result._sum.amount ?? 0, payments };
}

type RenewalRow = { ended: bigint; renewed: bigint; waiting: bigint };

async function renewalFigures({ from, to }: Period, now: Date) {
  const rows = await prisma.$queryRaw<RenewalRow[]>(Prisma.sql`
    WITH ending AS (
      SELECT p."id", p."endsAt",
             EXISTS (
               SELECT 1 FROM "PlanPurchase" nx
               WHERE nx."userId" = p."userId" AND nx."id" <> p."id"
                 AND nx."status" = 'PAID' AND nx."refundedAt" IS NULL
                 AND nx."paidAt" > p."paidAt" AND nx."paidAt" <= p."endsAt" + INTERVAL '7 days'
             ) AS renewed
      FROM "PlanPurchase" p
      JOIN "User" u ON u."id" = p."userId"
      WHERE ${learnerSql}
        AND p."status" = 'PAID' AND p."refundedAt" IS NULL
        AND p."endsAt" >= ${from} AND p."endsAt" < ${to}
    )
    SELECT COUNT(*) FILTER (WHERE renewed OR "endsAt" + INTERVAL '7 days' <= ${now}) AS ended,
           COUNT(*) FILTER (WHERE renewed) AS renewed,
           COUNT(*) FILTER (WHERE NOT renewed AND "endsAt" + INTERVAL '7 days' > ${now}) AS waiting
    FROM ending
  `);
  const row = rows[0];
  return { ...rate(n(row?.renewed), n(row?.ended)), waiting: n(row?.waiting) };
}

/**
 * Seats joined out of seats scheduled. A seat is a Pro learner (Pro when the
 * class started) placed in a published class that was not cancelled.
 * Placement uses today's practice results, as the class pages do.
 */
async function attendanceFigures({ from, to }: Period, now: Date) {
  const until = new Date(Math.min(to.getTime(), now.getTime()));
  const classes = await prisma.liveClass.findMany({
    where: { published: true, cancelledAt: null, startsAt: { gte: from, lt: until } },
    select: { id: true, kind: true, department: true, startsAt: true, attendance: { select: { userId: true } } },
  });
  if (classes.length === 0) return { ...rate(0, 0), classes: 0, joins: 0 };

  const earliest = classes.reduce((min, row) => (row.startsAt < min ? row.startsAt : min), classes[0].startsAt);
  const latest = classes.reduce((max, row) => (row.startsAt > max ? row.startsAt : max), classes[0].startsAt);
  const purchases = await prisma.planPurchase.findMany({
    where: {
      status: PlanPurchaseStatus.PAID,
      refundedAt: null,
      startsAt: { lte: latest },
      endsAt: { gt: earliest },
      user: learnerWhere,
    },
    select: { userId: true, startsAt: true, endsAt: true },
  });
  const users = await prisma.user.findMany({
    where: { id: { in: [...new Set(purchases.map((purchase) => purchase.userId))] } },
    select: { id: true, learnerProfile: { select: { department: true } } },
  });
  const placements = await placementsFor(users);

  let seats = 0;
  let joined = 0;
  let joins = 0;
  for (const liveClass of classes) {
    const attended = new Set(liveClass.attendance.map((row) => row.userId));
    joins += attended.size;
    const proThen = new Set(
      purchases
        .filter((purchase) => purchase.startsAt! <= liveClass.startsAt && purchase.endsAt! > liveClass.startsAt)
        .map((purchase) => purchase.userId),
    );
    for (const userId of proThen) {
      const placement = placements.get(userId);
      if (!placement || classFit(liveClass, placement) !== 'PLACED') continue;
      seats += 1;
      if (attended.has(userId)) joined += 1;
    }
  }
  return { ...rate(joined, seats), classes: classes.length, joins };
}

type FailedRow = { action: string; reason: string; count: bigint };

async function failedFigures({ from, to }: Period) {
  const rows = await prisma.$queryRaw<FailedRow[]>(Prisma.sql`
    SELECT l."action", COALESCE(l."metadata"->>'error', '') AS reason, COUNT(*) AS count
    FROM "AuditLog" l
    LEFT JOIN "User" u ON u."id" = l."actorUserId"
    WHERE l."outcome" = 'FAILED' AND l."createdAt" >= ${from} AND l."createdAt" < ${to}
      AND (u."id" IS NULL OR NOT u."isTest")
    GROUP BY 1, 2
    ORDER BY 3 DESC
  `);
  const groups = rows.map((row) => ({ action: row.action, reason: row.reason || null, count: n(row.count) }));
  return { total: groups.reduce((sum, row) => sum + row.count, 0), top: groups.slice(0, 10) };
}

/** Every metric for one period. */
export async function metricsFor(period: Period, now = new Date()) {
  const [learners, cohort, weeklyActive, activeLearners, scores, revenue, renewal, attendance, failed] = await Promise.all([
    prisma.user.count({ where: { ...learnerWhere, createdAt: { lt: period.to } } }),
    cohortFigures(period),
    activeLearnerCount(new Date(period.to.getTime() - 7 * DAY_MS), period.to),
    activeLearnerCount(period.from, period.to),
    scoreFigures(period),
    proRevenue(period),
    renewalFigures(period, now),
    attendanceFigures(period, now),
    failedFigures(period),
  ]);

  const values: Record<MetricKey, MetricValue> = {
    learners: { value: learners },
    newSignups: { value: cohort.signups },
    activated: rate(cohort.activated, cohort.signups),
    cameBack: rate(cohort.cameBack, cohort.activated),
    weeklyActive: { value: weeklyActive },
    activeLearners: { value: activeLearners },
    scoreChange: scores.scoreChange,
    retakeChange: scores.retakeChange,
    freeToPro: rate(cohort.paid, cohort.activated),
    proRevenue: { value: revenue.amount, numerator: revenue.payments },
    classAttendance: { value: attendance.value, numerator: attendance.numerator, denominator: attendance.denominator },
    renewal: { value: renewal.value, numerator: renewal.numerator, denominator: renewal.denominator },
    failedActions: { value: failed.total },
  };

  return {
    from: period.from.toISOString(),
    to: period.to.toISOString(),
    values,
    details: {
      signupsBySource: cohort.bySource,
      score: scores.scoreDetail,
      retakes: scores.retakeDetail,
      proPayments: revenue.payments,
      classes: { held: attendance.classes, joins: attendance.joins },
      renewalsWaiting: renewal.waiting,
      failedTop: failed.top,
    },
  };
}

// ---------------------------------------------------------------------------
// Retention by sign-up week
// ---------------------------------------------------------------------------

export const RETENTION_WEEKS = [1, 2, 4, 8] as const;
const COHORT_WEEKS = 12;

type RetentionRow = { week_start: Date; size: bigint; w1: bigint; w2: bigint; w4: bigint; w8: bigint };

/**
 * For each of the last 12 sign-up weeks (Monday to Sunday, Lagos), the share
 * of its learners active in week 1, 2, 4 and 8 after signing up. Week N is
 * days 7N to 7N+6 after the learner's own sign-up, so week 1 is their second
 * week. A week is shown only once every learner in the group has lived it.
 */
export async function retentionCohorts(now = new Date()) {
  const thisWeek = lagosWeekStartOf(now);
  const since = new Date(thisWeek.getTime() - (COHORT_WEEKS - 1) * 7 * DAY_MS);
  const rows = await prisma.$queryRaw<RetentionRow[]>(Prisma.sql`
    WITH cohort AS (
      SELECT u."id", u."createdAt",
             (date_trunc('week', u."createdAt" + INTERVAL '1 hour') - INTERVAL '1 hour') AS week_start
      FROM "User" u
      WHERE ${learnerSql} AND u."createdAt" >= ${since} AND u."createdAt" < ${now}
    ),
    act AS (
      SELECT a."userId" AS uid, a."submittedAt" AS at FROM "QuizAttempt" a
      JOIN cohort c ON c."id" = a."userId"
      WHERE a."status" = 'SUBMITTED' AND a."submittedAt" IS NOT NULL
      UNION ALL
      SELECT d."userId", d."finishedAt" FROM "DailyEntry" d
      JOIN cohort c ON c."id" = d."userId"
      WHERE d."finishedAt" IS NOT NULL
    ),
    weeks AS (
      SELECT DISTINCT c."id", c.week_start,
             FLOOR(EXTRACT(EPOCH FROM (act.at - c."createdAt")) / 604800)::int AS wk
      FROM cohort c JOIN act ON act.uid = c."id" AND act.at >= c."createdAt"
    )
    SELECT c.week_start,
           COUNT(DISTINCT c."id") AS size,
           COUNT(DISTINCT w."id") FILTER (WHERE w.wk = 1) AS w1,
           COUNT(DISTINCT w."id") FILTER (WHERE w.wk = 2) AS w2,
           COUNT(DISTINCT w."id") FILTER (WHERE w.wk = 4) AS w4,
           COUNT(DISTINCT w."id") FILTER (WHERE w.wk = 8) AS w8
    FROM cohort c LEFT JOIN weeks w ON w."id" = c."id"
    GROUP BY c.week_start
    ORDER BY c.week_start DESC
  `);

  return rows.map((row) => {
    const weekStart = new Date(row.week_start);
    const size = n(row.size);
    // The last learner of the group signed up by the end of its week.
    const lastSignup = weekStart.getTime() + 7 * DAY_MS;
    const at = (week: number, count: bigint) =>
      lastSignup + (week + 1) * 7 * DAY_MS > now.getTime() ? null : rate(n(count), size).value;
    return {
      weekStart: weekStart.toISOString(),
      size,
      week1: at(1, row.w1),
      week2: at(2, row.w2),
      week4: at(4, row.w4),
      week8: at(8, row.w8),
    };
  });
}

// ---------------------------------------------------------------------------
// The report: this period against the same span of the last one
// ---------------------------------------------------------------------------

export type MetricsReport = Awaited<ReturnType<typeof buildMetricsReport>>;

async function buildMetricsReport(kind: PeriodKind, now: Date) {
  const periods = periodsFor(kind, now);
  const [current, previous, cohorts] = await Promise.all([
    metricsFor(periods.current, now),
    metricsFor(periods.previous, now),
    retentionCohorts(now),
  ]);
  return { generatedAt: now.toISOString(), period: kind, definitions: METRIC_DEFINITIONS, current, previous, cohorts };
}

// Admin pages poll; the numbers are computed at most once a minute per period.
const reportCache = createTtlCache<MetricsReport>(METRICS_TTL_MS, PERIOD_KINDS.length);

export function getMetricsReport(kind: PeriodKind) {
  return reportCache.get(`metrics:${kind}`, () => buildMetricsReport(kind, new Date()));
}

/** After a change that alters who counts (a test account marked), show it at once. */
export function clearMetricsCache() {
  reportCache.clear();
}
