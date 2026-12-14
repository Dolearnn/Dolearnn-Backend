import { PlanPurchaseStatus, Prisma, QuizAttemptStatus } from '@prisma/client';
import { z } from 'zod';
import { AppError } from '../../../lib/http';
import { prisma } from '../../../lib/prisma';
import { getPlan } from '../../billing/billing.service';
import { getRules } from '../../billing/plans';
import { AVERAGE_FROM, BANDS, MIN_ANSWERS, STRONG_FROM } from '../../messages/audience';
import { LEARNER_ROLES, learnerSql } from '../../metrics/learners';
import { refreshIfStale } from '../../watch/watch.service';
import { openFlags, windowStart } from '../audit/activity-view.service';
import { SENT_TO_LEARNER } from '../audit/activity-words';

/*
 * The Students page: one list of everyone. People who left their email but have
 * no account (leads) are in it with the learners, so a name is looked up in one
 * place. Staff, teachers and test accounts are not.
 */
export const PEOPLE_PLANS = ['LEAD', 'FREE', 'PRO', 'EXPIRED'] as const;
const STAGES = ['SIGNED_UP', 'ACTIVATED', 'CAME_BACK'] as const;

export const listPeopleSchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
  search: z.string().trim().max(100).optional(),
  plan: z.enum([...PEOPLE_PLANS, 'ARCHIVED']).optional(),
  department: z.enum(['SCIENCE', 'ARTS', 'COMMERCIAL']).optional(),
  level: z.enum(['SS2', 'SS3', 'RECENT_SCHOOL_LEAVER', 'OTHER']).optional(),
  band: z.enum(BANDS).optional(),
  stage: z.enum(STAGES).optional(),
  /** Only learners with an open flag on Students to watch. */
  flagged: z.enum(['true', 'false']).transform((value) => value === 'true').optional(),
  /** Here in this many Lagos days, today being the first. */
  seenDays: z.coerce.number().int().min(1).max(30).optional(),
});
export type ListPeopleInput = z.infer<typeof listPeopleSchema>;

type Plan = (typeof PEOPLE_PLANS)[number] | 'ARCHIVED';
type PersonRow = {
  kind: 'student' | 'lead';
  id: string;
  name: string | null;
  email: string;
  phone: string | null;
  department: string | null;
  level: string | null;
  plan: Plan;
  stage: (typeof STAGES)[number] | null;
  band: (typeof BANDS)[number] | null;
  joinedAt: Date;
  lastSeen: Date;
  leadStatus: string | null;
  leadSources: string[] | null;
};

/** Everyone, one row each. Leads are one row per address, and gone once that address has an account. */
async function peopleSql(now: Date) {
  const { graceDays } = await getRules();
  const graceFrom = new Date(now.getTime() - graceDays * 24 * 60 * 60 * 1000);
  return Prisma.sql`
    SELECT 'student' AS "kind", s."id", s."name", s."email", s."phone", s."department", s."level",
           CASE WHEN s."pro" THEN 'PRO' WHEN s."paidBefore" THEN 'EXPIRED' ELSE 'FREE' END AS "plan",
           CASE WHEN s."quizDays" >= 2 THEN 'CAME_BACK' WHEN s."quizDays" = 1 THEN 'ACTIVATED' ELSE 'SIGNED_UP' END AS "stage",
           CASE WHEN s."answers" IS NULL OR s."answers" < ${MIN_ANSWERS} THEN NULL
                WHEN s."correct" * 100.0 / s."answers" < ${AVERAGE_FROM} THEN 'struggling'
                WHEN s."correct" * 100.0 / s."answers" < ${STRONG_FROM} THEN 'average'
                ELSE 'strong' END AS "band",
           s."joinedAt", s."lastSeen", NULL AS "leadStatus", NULL::text[] AS "leadSources"
    FROM (
      SELECT u."id", u."name", u."email", COALESCE(lp."whatsapp", pp."whatsapp") AS "phone", lp."department", lp."stage" AS "level",
             u."createdAt" AS "joinedAt", stat."answers", stat."correct",
             -- A message we sent is not the learner being here.
             GREATEST(u."createdAt", (SELECT MAX(l."createdAt") FROM "AuditLog" l WHERE l."actorUserId" = u."id" AND l."action" <> ${SENT_TO_LEARNER})) AS "lastSeen",
             (SELECT COUNT(DISTINCT DATE(a."submittedAt" + INTERVAL '1 hour')) FROM "QuizAttempt" a
                WHERE a."userId" = u."id" AND a."status" = 'SUBMITTED' AND NOT a."isReview") AS "quizDays",
             -- The grace days after a payment and free days from an invite are Pro too.
             EXISTS (SELECT 1 FROM "PlanPurchase" p WHERE p."userId" = u."id" AND p."status" = 'PAID' AND p."refundedAt" IS NULL
                AND p."startsAt" <= ${now} AND p."endsAt" > ${graceFrom})
             OR EXISTS (SELECT 1 FROM "ProBonus" b WHERE b."userId" = u."id" AND b."cancelledAt" IS NULL AND b."startsAt" <= ${now} AND b."endsAt" > ${now}) AS "pro",
             EXISTS (SELECT 1 FROM "PlanPurchase" p WHERE p."userId" = u."id" AND p."status" = 'PAID' AND p."refundedAt" IS NULL
                AND p."endsAt" <= ${now}) AS "paidBefore"
      FROM "User" u
      LEFT JOIN "LearnerProfile" lp ON lp."userId" = u."id"
      LEFT JOIN "ParentProfile" pp ON pp."userId" = u."id"
      LEFT JOIN LATERAL (
        SELECT SUM(t."attempted") AS "answers", SUM(t."correct") AS "correct" FROM "UserTopicStat" t
        WHERE t."userId" = u."id" AND t."learnerId" = u."id"
      ) stat ON true
      WHERE ${learnerSql} AND u."status" = 'ACTIVE'
    ) s
    UNION ALL
    SELECT 'lead', (ARRAY_AGG(l."id" ORDER BY l."lastSubmittedAt" DESC))[1],
           (ARRAY_AGG(l."fullName" ORDER BY l."lastSubmittedAt" DESC) FILTER (WHERE l."fullName" IS NOT NULL))[1],
           LOWER(l."email"),
           (ARRAY_AGG(l."phone" ORDER BY l."lastSubmittedAt" DESC) FILTER (WHERE l."phone" IS NOT NULL))[1],
           NULL, NULL, CASE WHEN BOOL_AND(l."status" = 'ARCHIVED') THEN 'ARCHIVED' ELSE 'LEAD' END, NULL, NULL,
           MIN(l."createdAt"), MAX(l."lastSubmittedAt"),
           (ARRAY_AGG(l."status"::text ORDER BY l."lastSubmittedAt" DESC))[1], ARRAY_AGG(DISTINCT l."source"::text)
    FROM "Lead" l
    WHERE NOT EXISTS (SELECT 1 FROM "User" u WHERE u."email" = LOWER(l."email"))
    GROUP BY LOWER(l."email")`;
}

export async function listPeople(input: ListPeopleInput, now = new Date()) {
  await refreshIfStale();
  const people = await peopleSql(now);
  const has = (text: string, column: Prisma.Sql) => Prisma.sql`POSITION(LOWER(${text}) IN LOWER(COALESCE(${column}, ''))) > 0`;
  const digits = input.search?.replace(/\D/g, '').replace(/^(234|0)/, '') ?? '';
  // Everything but the plan, so the count beside each plan follows the other filters.
  const matching = Prisma.sql`
    SELECT * FROM (${people}) p WHERE TRUE
      ${
        input.search
          ? Prisma.sql`AND (${has(input.search, Prisma.sql`p."name"`)} OR ${has(input.search, Prisma.sql`p."email"`)}
              ${digits.length >= 4 ? Prisma.sql`OR POSITION(${digits} IN REGEXP_REPLACE(COALESCE(p."phone", ''), '\\D', '', 'g')) > 0` : Prisma.empty})`
          : Prisma.empty
      }
      ${input.department ? Prisma.sql`AND p."department" = ${input.department}` : Prisma.empty}
      ${input.level ? Prisma.sql`AND p."level" = ${input.level}` : Prisma.empty}
      ${input.band ? Prisma.sql`AND p."band" = ${input.band}` : Prisma.empty}
      ${input.stage ? Prisma.sql`AND p."stage" = ${input.stage}` : Prisma.empty}
      ${input.seenDays ? Prisma.sql`AND p."lastSeen" >= ${windowStart(input.seenDays, now)}` : Prisma.empty}
      ${input.flagged ? Prisma.sql`AND EXISTS (SELECT 1 FROM "WatchFlag" f WHERE f."userId" = p."id" AND f."clearedAt" IS NULL AND f."handledAt" IS NULL)` : Prisma.empty}`;

  const [counted, rows] = await Promise.all([
    prisma.$queryRaw<Array<{ plan: Plan; count: number }>>(Prisma.sql`SELECT m."plan", COUNT(*)::int AS "count" FROM (${matching}) m GROUP BY 1`),
    prisma.$queryRaw<PersonRow[]>(Prisma.sql`
      SELECT * FROM (${matching}) m
      WHERE ${input.plan ? Prisma.sql`m."plan" = ${input.plan}` : Prisma.sql`m."plan" <> 'ARCHIVED'`}
      ORDER BY m."lastSeen" DESC, m."id"
      LIMIT ${input.pageSize} OFFSET ${(input.page - 1) * input.pageSize}`),
  ]);

  const counts = { LEAD: 0, FREE: 0, PRO: 0, EXPIRED: 0, ARCHIVED: 0 };
  for (const { plan, count } of counted) counts[plan] = count;
  const total = input.plan ? counts[input.plan] : counts.LEAD + counts.FREE + counts.PRO + counts.EXPIRED;
  const flags = await openFlags(rows.filter((row) => row.kind === 'student').map((row) => row.id));
  return {
    // The learners' emails stay out of the list: an admin sees one only where it is needed, to fix or merge it.
    people: rows.map(({ email, phone, ...row }) => ({
      ...row,
      joinedAt: row.joinedAt.toISOString(),
      lastSeen: row.lastSeen.toISOString(),
      flag: flags.get(row.id)?.[0] ?? null,
      email: row.kind === 'lead' ? email : null,
      phone: row.kind === 'lead' ? phone : null,
    })),
    counts,
    pagination: { page: input.page, pageSize: input.pageSize, total, totalPages: Math.max(1, Math.ceil(total / input.pageSize)) },
  };
}

const RECENT = 5;

/** What the side panel shows beside the student's days: plan, scores and payments. */
export async function getPersonRecord(userId: string) {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { role: true } });
  if (!user || !LEARNER_ROLES.some((role) => role === user.role)) throw new AppError(404, 'That student account was not found.');
  const submitted = { userId, status: QuizAttemptStatus.SUBMITTED, isReview: false };
  const [plan, quizzes, scores, payments, mergedAccounts] = await Promise.all([
    getPlan(userId),
    prisma.quizAttempt.count({ where: submitted }),
    prisma.quizAttempt.findMany({
      where: { ...submitted, scorePercent: { not: null } },
      orderBy: { submittedAt: 'desc' },
      take: RECENT,
      select: { id: true, scorePercent: true, submittedAt: true, isUtme: true, isDaily: true, subject: { select: { name: true } } },
    }),
    prisma.planPurchase.findMany({
      where: { userId, status: PlanPurchaseStatus.PAID },
      orderBy: { paidAt: 'desc' },
      take: RECENT,
      select: { id: true, product: true, amount: true, paidAt: true, refundedAt: true },
    }),
    prisma.user.count({ where: { mergedIntoId: userId } }),
  ]);
  return {
    plan: plan.plan,
    expired: plan.status === 'EXPIRED',
    proUntil: plan.proUntil,
    quizzes,
    scores: scores.map(({ subject, isUtme, isDaily, ...row }) => ({ ...row, name: isUtme ? 'UTME paper' : isDaily ? 'Daily quiz' : subject.name })),
    payments,
    mergedAccounts,
  };
}
