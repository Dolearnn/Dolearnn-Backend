import { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { createTtlCache } from '../../lib/ttl-cache';
import {
  COMPARED_UNITS,
  MIN_STUDENTS,
  PERCENT_THRESHOLD,
  POINTS_THRESHOLD,
  biggestMovers,
  byImportance,
  changeOf,
  valueOf,
  type MetricUnit,
  type MetricValue,
} from './compare';
import { learnerSql, learnerWhere } from './learners';
import {
  COMPARED_KEYS,
  activeLearnerCount,
  cohortFigures,
  loadObservations,
  type ComparedKey,
  type Dimension,
  type Observations,
  type Period,
  paidEndSql,
} from './observations';

export { cohortFigures, learnerSql, learnerWhere };

/*
 * The one place admin numbers are defined (Launch and Growth Plan, section 7).
 * Overview, Insights, the sign-up funnel, the payments page and the Monday
 * email all read from here, so a word like "learner" or "came back" means the
 * same everywhere.
 *
 * Rules for every number: Lagos time (UTC+1, no daylight saving); only learner
 * accounts (learners.ts), never staff, teachers or accounts marked isTest; page
 * views never count as activity. A number stands as it was at the end of its
 * period, so this week so far and the same days last week are a fair match.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const LAGOS_OFFSET_MS = 60 * 60 * 1000;
// The plan allows up to 5 minutes; the report covers 8 weeks, so it is kept for 2.
const METRICS_TTL_MS = 2 * 60 * 1000;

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
      'Pro payments whose 7 days to renew ran out in the period (their time ended up to a week before): the share paid again before the end or within those 7 days.',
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

export const PERIOD_KINDS = ['week', 'last_week', 'month'] as const;
export type PeriodKind = (typeof PERIOD_KINDS)[number];

/** Midnight at the start of `date`'s Lagos day, as a UTC instant. */
export function lagosMidnight(date: Date) {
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
 * Wednesday afternoon, Monday to Wednesday afternoon of both weeks. last_week
 * is the last full week against the one before it, for a Monday morning.
 */
export function periodsFor(kind: PeriodKind, now = new Date()): { current: Period; previous: Period } {
  if (kind === 'last_week') {
    const to = lagosWeekStartOf(now);
    const from = new Date(to.getTime() - 7 * DAY_MS);
    return { current: { from, to }, previous: { from: new Date(from.getTime() - 7 * DAY_MS), to: from } };
  }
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

const n = (value: unknown) => (value === null || value === undefined ? 0 : Number(value));
const rate = (numerator: number, denominator: number) =>
  denominator === 0 ? null : Math.round((numerator / denominator) * 1000) / 10;
const round1 = (value: number | null) => (value === null ? null : Math.round(value * 10) / 10);

type RetakeRow = { retakes: bigint; improved: bigint; avg_before: number | null; avg_after: number | null };

async function retakeFigures({ from, to }: Period) {
  const retakes = await prisma.$queryRaw<RetakeRow[]>(Prisma.sql`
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
    `);
  const row = retakes[0];
  const before = row?.avg_before ?? null;
  const after = row?.avg_after ?? null;
  return {
    value: before === null || after === null ? null : round1(after - before),
    numerator: n(row?.improved),
    denominator: n(row?.retakes),
  };
}

/** Pro payments that ended in the last 7 days of the period and are not renewed yet. */
async function renewalsWaiting({ to }: Period) {
  const rows = await prisma.$queryRaw<Array<{ waiting: bigint }>>(Prisma.sql`
    SELECT COUNT(*) AS waiting
    FROM "PlanPurchase" p
    JOIN "User" u ON u."id" = p."userId"
    WHERE ${learnerSql} AND p."status" = 'PAID' AND p."refundedAt" IS NULL
      AND ${paidEndSql} < ${to} AND ${paidEndSql} + INTERVAL '7 days' >= ${to}
      AND NOT EXISTS (
        SELECT 1 FROM "PlanPurchase" nx
        WHERE nx."userId" = p."userId" AND nx."id" <> p."id" AND nx."status" = 'PAID'
          AND nx."refundedAt" IS NULL AND nx."paidAt" > p."paidAt" AND nx."paidAt" < ${to}
      )
  `);
  return n(rows[0]?.waiting);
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

/** Every metric for one period, with the observations they were worked out from. */
export async function metricsFor(period: Period) {
  const [learners, loaded, activeLearners, retakeChange, waiting, failed] = await Promise.all([
    prisma.user.count({ where: { ...learnerWhere, createdAt: { lt: period.to } } }),
    loadObservations(period),
    activeLearnerCount(period.from, period.to),
    retakeFigures(period),
    renewalsWaiting(period),
    failedFigures(period),
  ]);
  const compared = Object.fromEntries(
    COMPARED_KEYS.map((key) => [key, valueOf(key, loaded.observations[key])]),
  ) as Record<ComparedKey, MetricValue>;
  const values: Record<MetricKey, MetricValue> = {
    ...compared,
    learners: { value: learners },
    activeLearners: { value: activeLearners },
    retakeChange,
    failedActions: { value: failed.total },
  };
  return {
    from: period.from.toISOString(),
    to: period.to.toISOString(),
    values,
    details: {
      proPayments: values.proRevenue.numerator ?? 0,
      classes: loaded.classes,
      renewalsWaiting: waiting,
      failedTop: failed.top,
    },
    observations: loaded.observations,
  };
}

// ---------------------------------------------------------------------------
// This week against last week
// ---------------------------------------------------------------------------

const TREND_WEEKS = 8;

/** The same span of each of the 8 weeks up to this one, oldest first. */
async function trendBefore(current: Period) {
  const weeks: Array<{ from: Date; observations: Observations }> = [];
  // One week at a time, so the report never takes every database connection.
  for (let back = TREND_WEEKS - 1; back >= 2; back -= 1) {
    const shift = (date: Date) => new Date(date.getTime() - back * 7 * DAY_MS);
    const period = { from: shift(current.from), to: shift(current.to) };
    weeks.push({ from: period.from, observations: (await loadObservations(period)).observations });
  }
  return weeks;
}

type Measured = Awaited<ReturnType<typeof metricsFor>>;

/** One row per metric, biggest real drop first, with its 8-week trend. */
export async function weeklyComparison(periods: { current: Period; previous: Period }, current: Measured, previous: Measured) {
  const weeks = [
    ...(await trendBefore(periods.current)),
    { from: periods.previous.from, observations: previous.observations },
    { from: periods.current.from, observations: current.observations },
  ];
  const rows = COMPARED_KEYS.map((key) => ({
    key,
    unit: COMPARED_UNITS[key],
    now: current.values[key],
    before: previous.values[key],
    ...changeOf(key, current.values[key], previous.values[key]),
    trend: weeks.map((week) => valueOf(key, week.observations[key]).value),
  })).sort(byImportance);
  return {
    weekStarts: weeks.map((week) => week.from.toISOString()),
    rows,
    movers: biggestMovers(current.observations, previous.observations),
    rules: { points: POINTS_THRESHOLD, percent: PERCENT_THRESHOLD, students: MIN_STUDENTS },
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
      lastSignup + (week + 1) * 7 * DAY_MS > now.getTime() ? null : rate(n(count), size);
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
  const [current, previous, cohorts, activeToday] = await Promise.all([
    metricsFor(periods.current),
    metricsFor(periods.previous),
    retentionCohorts(now),
    activeLearnerCount(lagosMidnight(now), now),
  ]);
  const comparison = kind !== 'month' ? await weeklyComparison(periods, current, previous) : null;
  const { observations: _current, ...currentReport } = current;
  const { observations: _previous, ...previousReport } = previous;
  return {
    generatedAt: now.toISOString(),
    period: kind,
    definitions: METRIC_DEFINITIONS,
    activeToday,
    current: currentReport,
    previous: previousReport,
    comparison,
    cohorts,
  };
}

// Admin pages poll; the numbers are computed at most once every 2 minutes per period.
const reportCache = createTtlCache<MetricsReport>(METRICS_TTL_MS, PERIOD_KINDS.length);

export function getMetricsReport(kind: PeriodKind) {
  return reportCache.get(`metrics:${kind}`, () => buildMetricsReport(kind, new Date()));
}

/** After a change that alters who counts (a test account marked), show it at once. */
export function clearMetricsCache() {
  reportCache.clear();
}

// ---------------------------------------------------------------------------
// The students behind a number
// ---------------------------------------------------------------------------

const LIST_LIMIT = 200;

/**
 * The learners a number was worked out from, for the same from and to as the
 * report that showed it. For rates, `show` picks those who did it or did not.
 */
export async function studentsBehind(input: {
  metric: ComparedKey;
  from: Date;
  to: Date;
  show: 'all' | 'done' | 'missed';
  dimension?: Dimension;
  group?: string;
}) {
  const { observations } = await loadObservations({ from: input.from, to: input.to });
  const unit = COMPARED_UNITS[input.metric];
  const rows = observations[input.metric].filter((row) => !input.dimension || row.dims[input.dimension] === input.group);

  const byUser = new Map<string, typeof rows>();
  for (const row of rows) byUser.set(row.userId, [...(byUser.get(row.userId) ?? []), row]);
  const matching = [...byUser].filter(([, own]) => {
    if (unit !== 'percent' || input.show === 'all') return true;
    return own.some((row) => row.done === (input.show === 'done'));
  });

  const ids = matching.map(([id]) => id).slice(0, LIST_LIMIT);
  const [users, quizzes, dailies] = await Promise.all([
    prisma.user.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        name: true,
        createdAt: true,
        signupSource: true,
        learnerProfile: { select: { department: true, whatsapp: true } },
      },
    }),
    prisma.quizAttempt.groupBy({ by: ['userId'], where: { userId: { in: ids }, status: 'SUBMITTED' }, _max: { submittedAt: true } }),
    prisma.dailyEntry.groupBy({ by: ['userId'], where: { userId: { in: ids }, finishedAt: { not: null } }, _max: { finishedAt: true } }),
  ]);
  const lastActive = new Map<string, number>();
  const seen = (id: string | null, at: Date | null) => {
    if (id && at) lastActive.set(id, Math.max(lastActive.get(id) ?? 0, at.getTime()));
  };
  quizzes.forEach((row) => seen(row.userId, row._max.submittedAt));
  dailies.forEach((row) => seen(row.userId, row._max.finishedAt));

  const detail = (own: typeof rows) => {
    if (input.metric === 'classAttendance') {
      const missed = [...new Set(own.filter((row) => !row.done).map((row) => row.note))];
      const joined = own.filter((row) => row.done).length;
      return `Joined ${joined} of ${own.length}${missed.length ? `, missed ${missed.join(', ')}` : ''}`;
    }
    if (unit === 'naira') return `\u20A6${own.reduce((sum, row) => sum + (row.value ?? 0), 0).toLocaleString('en-NG')}`;
    const notes = [...new Set(own.flatMap((row) => row.note ?? []))];
    return notes.length ? notes.join(', ') : null;
  };
  const students = users
    .map((user) => ({
      id: user.id,
      name: user.name,
      department: user.learnerProfile?.department ?? null,
      source: user.signupSource,
      whatsapp: user.learnerProfile?.whatsapp ?? null,
      signedUpAt: user.createdAt.toISOString(),
      lastActiveAt: lastActive.has(user.id) ? new Date(lastActive.get(user.id)!).toISOString() : null,
      detail: detail(byUser.get(user.id)!),
    }))
    // Longest quiet first: those are the ones to reach.
    .sort((a, b) => (a.lastActiveAt ?? '').localeCompare(b.lastActiveAt ?? ''));
  return { total: matching.length, students };
}
