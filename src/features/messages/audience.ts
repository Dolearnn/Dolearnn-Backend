import { Prisma, type Role } from '@prisma/client';
import { z } from 'zod';
import { AppError } from '../../lib/http';
import { prisma } from '../../lib/prisma';
import { learnerSql } from '../metrics/learners';
import { lagosDay } from '../quiz/quiz.service';
import { learnerStageSchema } from '../student/student.schemas';
import { getWatchSettings } from '../watch/watch.service';

/*
 * Who an admin can write to. A group is a rule, not a list: it is worked out
 * when it is counted and again when the message goes, so someone who has come
 * back since is no longer in "Came once, never returned".
 */
const DAY_MS = 24 * 60 * 60 * 1000;
const INACTIVE_DAYS = 5;
const PRO_ENDING_DAYS = 7;
// The band lines of the growth plan, and the answers a subject score needs.
export const AVERAGE_FROM = 40;
export const STRONG_FROM = 75;
export const MIN_ANSWERS = 10;

export const GROUPS = ['no_quiz', 'came_once', 'inactive', 'locked_out', 'pro_ending', 'leads'] as const;
export type Group = (typeof GROUPS)[number];
export const BANDS = ['struggling', 'average', 'strong'] as const;

export const GROUP_NAMES: Record<Group, string> = {
  no_quiz: 'Signed up but no quiz',
  came_once: 'Came once, never returned',
  inactive: `Inactive ${INACTIVE_DAYS}+ days`,
  locked_out: 'Locked out',
  pro_ending: 'Pro ending this week',
  leads: 'Leads who never signed up',
};
const BAND_NAMES = { struggling: 'Struggling', average: 'Average', strong: 'Strong' };
const STAGE_NAMES: Record<string, string> = { RECENT_SCHOOL_LEAVER: 'School leavers', OTHER: 'Other classes' };

export const audienceSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('student'), userId: z.string().trim().min(1).max(60) }),
  z.object({ type: z.literal('group'), group: z.enum(GROUPS) }),
  z.object({
    type: z.literal('band'),
    subjectId: z.string().trim().min(1).max(60),
    band: z.enum(BANDS),
    stage: learnerStageSchema.optional(),
  }),
]);
export type Audience = z.infer<typeof audienceSchema>;

export type Recipient = {
  userId: string | null;
  leadId: string | null;
  role: Role | null;
  email: string;
  name: string;
  emailOff: boolean;
  whatsapp: string | null;
  weakestTopicId: string | null;
  weakestTopic: string | null;
  score: number | null;
};

type Learner = Recipient & {
  userId: string;
  stage: string | null;
  failedSignIns: number;
  activeDays: number;
  lastActiveAt: Date | null;
  proUntil: Date | null;
  subjectAnswers: number;
  subjectCorrect: number;
};

/** Active learners with what the groups and the {details} need. */
function loadLearners(where: Prisma.Sql, subjectId: string | null = null) {
  return prisma.$queryRaw<Learner[]>(Prisma.sql`
    SELECT u."id" AS "userId", NULL AS "leadId", u."role"::text AS "role", u."email", u."name",
           u."emailRemindersOff" AS "emailOff", u."failedSignIns",
           COALESCE(lp."whatsapp", pp."whatsapp") AS "whatsapp", lp."stage",
           act."days" AS "activeDays", act."last" AS "lastActiveAt",
           -- Free days from an invite push a payer's end date back. Alone they are not a plan to renew.
           (SELECT GREATEST(MAX(p."endsAt"), (SELECT MAX(b."endsAt") FROM "ProBonus" b WHERE b."userId" = u."id" AND b."cancelledAt" IS NULL))
              FROM "PlanPurchase" p WHERE p."userId" = u."id" AND p."status" = 'PAID' AND p."refundedAt" IS NULL
              HAVING COUNT(*) > 0) AS "proUntil",
           (SELECT a."scorePercent" FROM "QuizAttempt" a
              WHERE a."userId" = u."id" AND a."status" = 'SUBMITTED' AND NOT a."isReview"
              ORDER BY a."submittedAt" DESC LIMIT 1) AS "score",
           weak."id" AS "weakestTopicId", weak."name" AS "weakestTopic",
           COALESCE(sub."answers", 0) AS "subjectAnswers", COALESCE(sub."correct", 0) AS "subjectCorrect"
    FROM "User" u
    LEFT JOIN "LearnerProfile" lp ON lp."userId" = u."id"
    LEFT JOIN "ParentProfile" pp ON pp."userId" = u."id"
    LEFT JOIN LATERAL (
      SELECT COUNT(DISTINCT (x."at" + interval '1 hour')::date)::int AS "days", MAX(x."at") AS "last" FROM (
        SELECT a."submittedAt" AS "at" FROM "QuizAttempt" a WHERE a."userId" = u."id" AND a."status" = 'SUBMITTED'
        UNION ALL
        SELECT d."finishedAt" FROM "DailyEntry" d WHERE d."userId" = u."id" AND d."finishedAt" IS NOT NULL
      ) x
    ) act ON true
    LEFT JOIN LATERAL (
      SELECT t."id", t."name" FROM "UserTopicStat" s JOIN "Topic" t ON t."id" = s."topicId"
      WHERE s."userId" = u."id" AND s."learnerId" = u."id" AND s."attempted" > 0 AND s."correct" < s."attempted"
      ORDER BY s."correct"::float / s."attempted", s."attempted" DESC LIMIT 1
    ) weak ON true
    LEFT JOIN LATERAL (
      SELECT SUM(s."attempted")::int AS "answers", SUM(s."correct")::int AS "correct"
      FROM "UserTopicStat" s JOIN "Topic" t ON t."id" = s."topicId"
      WHERE s."userId" = u."id" AND s."learnerId" = u."id" AND t."subjectId" = ${subjectId}
    ) sub ON true
    WHERE u."status" = 'ACTIVE' AND ${where}
    ORDER BY u."createdAt" DESC`);
}

const daysSince = (date: Date, now: Date) =>
  Math.round((Date.parse(`${lagosDay(now)}T00:00:00Z`) - Date.parse(`${lagosDay(date)}T00:00:00Z`)) / DAY_MS);

async function groupRules(now: Date): Promise<Record<Exclude<Group, 'leads'>, (learner: Learner) => boolean>> {
  const { failedSignIns } = await getWatchSettings();
  return {
    no_quiz: (learner) => learner.activeDays === 0,
    came_once: (learner) => learner.activeDays === 1 && daysSince(learner.lastActiveAt!, now) >= 1,
    inactive: (learner) => Boolean(learner.lastActiveAt) && daysSince(learner.lastActiveAt!, now) >= INACTIVE_DAYS,
    locked_out: (learner) => learner.failedSignIns >= failedSignIns,
    pro_ending: ({ proUntil }) =>
      Boolean(proUntil) && proUntil! > now && proUntil!.getTime() <= now.getTime() + PRO_ENDING_DAYS * DAY_MS,
  };
}

/** Waitlist and newsletter emails with no account, one row per address. */
async function loadLeads(): Promise<Recipient[]> {
  const rows = await prisma.$queryRaw<Array<{ id: string; email: string; name: string | null; phone: string | null }>>(Prisma.sql`
    SELECT DISTINCT ON (lower(l."email")) l."id", l."email", l."fullName" AS "name", l."phone"
    FROM "Lead" l
    WHERE l."status" <> 'ARCHIVED'
      AND NOT EXISTS (SELECT 1 FROM "User" u WHERE lower(u."email") = lower(l."email"))
      AND NOT EXISTS (SELECT 1 FROM "Lead" o WHERE lower(o."email") = lower(l."email") AND o."emailOff")
    ORDER BY lower(l."email"), (l."fullName" IS NULL), l."createdAt"`);
  return rows.map((row) => ({
    userId: null,
    leadId: row.id,
    role: null,
    email: row.email,
    name: row.name ?? '',
    emailOff: false,
    whatsapp: row.phone,
    weakestTopicId: null,
    weakestTopic: null,
    score: null,
  }));
}

/** The groups with how many people are in each right now. */
export async function countGroups(now = new Date()) {
  const [learners, rules, leads] = await Promise.all([loadLearners(learnerSql), groupRules(now), loadLeads()]);
  return GROUPS.map((group) => ({
    group,
    name: GROUP_NAMES[group],
    count: group === 'leads' ? leads.length : learners.filter(rules[group]).length,
  }));
}

export async function findAudience(audience: Audience, now = new Date()): Promise<Recipient[]> {
  if (audience.type === 'student') {
    return loadLearners(Prisma.sql`u."id" = ${audience.userId} AND u."role" IN ('STUDENT', 'PARENT')`);
  }
  if (audience.type === 'group') {
    if (audience.group === 'leads') return loadLeads();
    const [learners, rules] = await Promise.all([loadLearners(learnerSql), groupRules(now)]);
    return learners.filter(rules[audience.group]);
  }
  const learners = await loadLearners(learnerSql, audience.subjectId);
  return learners.filter((learner) => {
    if (learner.subjectAnswers < MIN_ANSWERS) return false;
    if (audience.stage && learner.stage !== audience.stage) return false;
    const percent = (learner.subjectCorrect / learner.subjectAnswers) * 100;
    const band = percent < AVERAGE_FROM ? 'struggling' : percent < STRONG_FROM ? 'average' : 'strong';
    return band === audience.band;
  });
}

/** How the audience is named in the list of messages: "SS3, Average in Mathematics". */
export async function nameAudience(audience: Audience) {
  if (audience.type === 'group') return GROUP_NAMES[audience.group];
  if (audience.type === 'student') {
    const user = await prisma.user.findUnique({ where: { id: audience.userId }, select: { name: true } });
    if (!user) throw new AppError(404, 'That student no longer exists.');
    return user.name;
  }
  const subject = await prisma.subject.findUnique({ where: { id: audience.subjectId }, select: { name: true } });
  if (!subject) throw new AppError(404, 'That subject no longer exists.');
  const stage = audience.stage ? `${STAGE_NAMES[audience.stage] ?? audience.stage}, ` : '';
  return `${stage}${BAND_NAMES[audience.band]} in ${subject.name}`;
}

export async function searchStudents(query: string) {
  const users = await prisma.user.findMany({
    where: {
      role: { in: ['STUDENT', 'PARENT'] },
      status: 'ACTIVE',
      OR: [{ name: { contains: query, mode: 'insensitive' } }, { email: { contains: query, mode: 'insensitive' } }, { id: query }],
    },
    select: { id: true, name: true, email: true },
    orderBy: { name: 'asc' },
    take: 8,
  });
  return users;
}
