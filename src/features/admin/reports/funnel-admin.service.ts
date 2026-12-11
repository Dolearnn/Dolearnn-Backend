import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../../../lib/prisma';
import { createTtlCache } from '../../../lib/ttl-cache';
import { cohortFigures, learnerSql } from '../../metrics/metrics.service';

// Each step scans the period's sign-ups and their attempts, so a report is
// computed at most once a minute per period.
const FUNNEL_TTL_MS = 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
export const FUNNEL_PERIODS = [7, 30, 90] as const;

export const funnelQuerySchema = z.object({
  days: z.coerce
    .number()
    .int()
    .refine((value) => (FUNNEL_PERIODS as readonly number[]).includes(value), 'Choose 7, 30 or 90 days')
    .default(30),
});

type FunnelRow = {
  onboarded: bigint;
  tutor_requested: bigint;
};

const funnelCache = createTtlCache<FunnelReport>(FUNNEL_TTL_MS, FUNNEL_PERIODS.length);

export type FunnelReport = Awaited<ReturnType<typeof buildFunnelReport>>;

/**
 * How learners who signed up in the last `days` moved through the product,
 * using the shared definitions (src/features/metrics/metrics.service.ts):
 * signed up, set up a study plan, activated, came back, paid for Pro within
 * 30 days, asked for a tutor. Each step counts people from the same sign-up
 * group. Guest Daily players are reported beside it, as they have no account
 * to follow.
 */
async function buildFunnelReport(days: number) {
  const now = new Date();
  const since = new Date(now.getTime() - days * DAY_MS);

  const [cohort, rows, guestDaily] = await Promise.all([
    cohortFigures({ from: since, to: now }),
    prisma.$queryRaw<FunnelRow[]>(Prisma.sql`
      WITH cohort AS (
        SELECT u."id" FROM "User" u
        WHERE ${learnerSql} AND u."createdAt" >= ${since} AND u."createdAt" < ${now}
      ),
      tutor AS (
        SELECT DISTINCT p."userId"
        FROM "Intake" i
        JOIN "Student" s ON s."id" = i."studentId"
        JOIN "ParentProfile" p ON p."id" = s."parentId"
        JOIN cohort c ON c."id" = p."userId"
      )
      SELECT
        (SELECT COUNT(*) FROM "LearnerProfile" lp JOIN cohort c ON c."id" = lp."userId" WHERE lp."onboardingCompleted") AS onboarded,
        (SELECT COUNT(*) FROM tutor) AS tutor_requested
    `),
    // A guest's entry moves onto their account when they sign up, so these are
    // guests who have not (yet) signed up.
    prisma.dailyEntry.findMany({
      where: { userId: null, guestKey: { not: null }, startedAt: { gte: since } },
      distinct: ['guestKey'],
      select: { guestKey: true },
    }),
  ]);

  const row = rows[0];
  const count = (value: bigint | undefined) => Number(value ?? 0);
  const signedUp = cohort.signups;
  const steps = [
    { key: 'signedUp', label: 'Signed up', count: signedUp },
    { key: 'onboarded', label: 'Set up their study plan', count: count(row?.onboarded) },
    { key: 'activated', label: 'Finished a quiz within 24 hours', count: cohort.activated },
    { key: 'cameBack', label: 'Came back on a second day within 7 days', count: cohort.cameBack },
    { key: 'paid', label: 'Paid for Pro within 30 days', count: cohort.paid },
    { key: 'tutorRequested', label: 'Asked for a tutor', count: count(row?.tutor_requested) },
  ];

  return {
    days,
    since: since.toISOString(),
    steps: steps.map((step) => ({
      ...step,
      percentOfSignups: signedUp === 0 ? 0 : Math.round((step.count / signedUp) * 100),
    })),
    bySource: cohort.bySource,
    guestDailyPlayers: guestDaily.length,
  };
}

export function getFunnelReport(days: number) {
  return funnelCache.get(`funnel:${days}`, () => buildFunnelReport(days));
}
