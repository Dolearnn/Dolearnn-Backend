import { Prisma } from '@prisma/client';
import { AppError } from '../../../lib/http';
import { prisma } from '../../../lib/prisma';
import { AuditCategory } from '../../audit/audit.service';
import { LEARNER_ROLES, learnerSql, learnerWhere } from '../../metrics/learners';
import { activeLearnerCount } from '../../metrics/observations';
import { lagosMidnight } from '../../metrics/metrics.service';
import { FLAG_TYPES, type FlagType } from '../../watch/watch.detect';
import { refreshIfStale } from '../../watch/watch.service';
import { NOT_AN_ACTION, SENT_TO_LEARNER, actionWords, failureWords, requestOf, statusOf, type LoggedRow } from './activity-words';
import type { ListActivityStudentsInput } from './audit-admin.schemas';
import { buildStory } from './student-story';

/*
 * The Activity log for people who run the site: one row per learner, one
 * learner's days as a story, and what went wrong grouped so it can be fixed.
 * Learners only: staff, teachers and test accounts are in the raw feed
 * (audit-admin.service.ts).
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const STORY_DAYS = 30;
const STORY_EVENTS = 5000;
const FAILURES_READ = 5000;

/** Midnight in Lagos, `days` days ago counting today as the first. */
export function windowStart(days: number, now = new Date()) {
  return new Date(lagosMidnight(now).getTime() - (days - 1) * DAY_MS);
}

// ---------------------------------------------------------------------------
// Students
// ---------------------------------------------------------------------------

/** How far a learner has got, whenever they got there. The furthest one wins. */
export const STAGES = ['SIGNED_UP', 'ACTIVATED', 'CAME_BACK', 'PRO'] as const;
export type Stage = (typeof STAGES)[number];

type StudentRow = { id: string; name: string; department: string | null; createdAt: Date; lastSeen: Date; stage: Stage };

const studentRows = (extra: Prisma.Sql, now = new Date()) => Prisma.sql`
  SELECT s.*, CASE WHEN s."pro" THEN 'PRO' WHEN s."quizDays" >= 2 THEN 'CAME_BACK' WHEN s."quizDays" = 1 THEN 'ACTIVATED' ELSE 'SIGNED_UP' END AS "stage"
  FROM (
    SELECT u."id", u."name", lp."department", u."createdAt",
           -- A message we sent is not the learner being here.
           GREATEST(u."createdAt", (SELECT MAX(l."createdAt") FROM "AuditLog" l WHERE l."actorUserId" = u."id" AND l."action" <> ${SENT_TO_LEARNER})) AS "lastSeen",
           (SELECT COUNT(DISTINCT DATE(a."submittedAt" + INTERVAL '1 hour')) FROM "QuizAttempt" a
              WHERE a."userId" = u."id" AND a."status" = 'SUBMITTED' AND NOT a."isReview") AS "quizDays",
           EXISTS (SELECT 1 FROM "PlanPurchase" p WHERE p."userId" = u."id" AND p."status" = 'PAID' AND p."refundedAt" IS NULL
              AND p."startsAt" <= ${now} AND p."endsAt" > ${now}) AS "pro"
    FROM "User" u LEFT JOIN "LearnerProfile" lp ON lp."userId" = u."id"
    WHERE ${learnerSql} AND u."status" = 'ACTIVE' ${extra}
  ) s`;

export async function listActivityStudents(input: ListActivityStudentsInput) {
  await refreshIfStale();
  const flagged = Prisma.sql`AND EXISTS (SELECT 1 FROM "WatchFlag" f WHERE f."userId" = u."id" AND f."clearedAt" IS NULL AND f."handledAt" IS NULL)`;
  const rows = studentRows(Prisma.sql`
    ${input.search ? Prisma.sql`AND POSITION(LOWER(${input.search}) IN LOWER(u."name")) > 0` : Prisma.empty}
    ${input.department ? Prisma.sql`AND lp."department" = ${input.department}` : Prisma.empty}
    ${input.flagged ? flagged : Prisma.empty}`);
  const students = await prisma.$queryRaw<Array<StudentRow & { total: number }>>(Prisma.sql`
    SELECT t."id", t."name", t."department", t."createdAt", t."lastSeen", t."stage", COUNT(*) OVER ()::int AS "total"
    FROM (${rows}) t
    WHERE TRUE
      ${input.stage ? Prisma.sql`AND t."stage" = ${input.stage}` : Prisma.empty}
      ${input.seenDays ? Prisma.sql`AND t."lastSeen" >= ${windowStart(input.seenDays)}` : Prisma.empty}
    ORDER BY t."lastSeen" DESC, t."id"
    LIMIT ${input.pageSize} OFFSET ${(input.page - 1) * input.pageSize}`);

  const ids = students.map((student) => student.id);
  const [last, flags] = await Promise.all([lastActions(ids), openFlags(ids)]);
  const total = students[0]?.total ?? 0;
  return {
    students: students.map((student) => ({
      id: student.id,
      name: student.name,
      department: student.department,
      stage: student.stage,
      lastSeen: student.lastSeen.toISOString(),
      lastAction: last.get(student.id) ?? null,
      flag: flags.get(student.id)?.[0] ?? null,
    })),
    pagination: { page: input.page, pageSize: input.pageSize, total, totalPages: Math.max(1, Math.ceil(total / input.pageSize)) },
  };
}

async function lastActions(ids: string[]) {
  if (ids.length === 0) return new Map<string, { text: string; at: string; failed: boolean }>();
  const rows = await prisma.$queryRaw<Array<LoggedRow & { userId: string; createdAt: Date; failedSignIns: number }>>(Prisma.sql`
    SELECT u."id" AS "userId", u."failedSignIns", l."action", l."outcome", l."summary", l."metadata", l."createdAt"
    FROM "User" u
    CROSS JOIN LATERAL (
      SELECT * FROM "AuditLog" l WHERE l."actorUserId" = u."id" AND l."action" NOT IN (${Prisma.join(NOT_AN_ACTION)})
      ORDER BY l."createdAt" DESC LIMIT 1
    ) l
    WHERE u."id" IN (${Prisma.join(ids)})`);
  return new Map(
    rows.map((row) => {
      const failed = row.outcome === 'FAILED';
      const inARow = failed && row.action === 'SIGNED_IN' && row.failedSignIns > 1 ? `, ${row.failedSignIns} times in a row` : '';
      return [row.userId, { text: `${actionWords(row)}${inARow}`, at: row.createdAt.toISOString(), failed }];
    }),
  );
}

/** Each learner's flags from Students to watch, the most urgent first. */
export async function openFlags(ids: string[]) {
  const flags = await prisma.watchFlag.findMany({
    where: { userId: { in: ids }, clearedAt: null, handledAt: null },
    select: { userId: true, type: true, detail: true },
  });
  const rank = (type: string) => FLAG_TYPES.indexOf(type as FlagType);
  const byUser = new Map<string, Array<{ type: string; detail: string }>>();
  for (const { userId, type, detail } of flags.sort((a, b) => rank(a.type) - rank(b.type))) {
    byUser.set(userId, [...(byUser.get(userId) ?? []), { type, detail }]);
  }
  return byUser;
}

/** One learner's last 30 days, with their email and IP address for a super admin. */
export async function getStudentStory(userId: string, showContact: boolean, now = new Date()) {
  const [student] = await prisma.$queryRaw<StudentRow[]>(studentRows(Prisma.sql`AND u."id" = ${userId}`, now));
  if (!student) throw new AppError(404, 'This student was not found. Staff and test accounts are only in Everything.');

  const start = windowStart(STORY_DAYS, now);
  const from = student.createdAt > start ? student.createdAt : start;
  const mine = { actorUserId: userId, createdAt: { gte: from, lte: now } };
  const [user, events, visits, quizzes, firstQuiz, latest, flags] = await Promise.all([
    prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: {
        email: true,
        signupSource: true,
        referredBy: { select: { name: true } },
        learnerProfile: { select: { whatsapp: true } },
        parentProfile: { select: { whatsapp: true } },
      },
    }),
    prisma.auditLog.findMany({
      where: { ...mine, action: { not: 'PAGE_VIEWED' } },
      select: { action: true, outcome: true, summary: true, metadata: true, createdAt: true },
      orderBy: { createdAt: 'desc' },
      take: STORY_EVENTS,
    }),
    prisma.$queryRaw<Array<{ day: string }>>`
      SELECT DISTINCT TO_CHAR("createdAt" + INTERVAL '1 hour', 'YYYY-MM-DD') AS "day" FROM "AuditLog"
      WHERE "actorUserId" = ${userId} AND "action" = 'PAGE_VIEWED' AND "createdAt" >= ${from} AND "createdAt" <= ${now}`,
    prisma.quizAttempt.findMany({
      where: { userId, OR: [{ submittedAt: { gte: from, lte: now } }, { submittedAt: null, startedAt: { gte: from, lte: now } }] },
      select: {
        id: true,
        mode: true,
        isDaily: true,
        isUtme: true,
        isReview: true,
        retakeOfAttemptId: true,
        subjectIds: true,
        startedAt: true,
        submittedAt: true,
        correctCount: true,
        totalQuestions: true,
        subject: { select: { name: true } },
      },
    }),
    prisma.quizAttempt.findFirst({ where: { userId, submittedAt: { not: null } }, orderBy: { submittedAt: 'asc' }, select: { id: true } }),
    prisma.auditLog.findFirst({
      where: { actorUserId: userId, userAgent: { not: null } },
      orderBy: { createdAt: 'desc' },
      select: { userAgent: true, ipAddress: true },
    }),
    openFlags([userId]),
  ]);

  return {
    student: {
      id: student.id,
      name: student.name,
      department: student.department,
      stage: student.stage,
      joinedAt: student.createdAt.toISOString(),
      lastSeen: student.lastSeen.toISOString(),
      userAgent: latest?.userAgent ?? null,
      source: user.signupSource,
      invitedBy: user.referredBy?.name ?? null,
      whatsapp: user.learnerProfile?.whatsapp ?? user.parentProfile?.whatsapp ?? null,
      flags: flags.get(userId) ?? [],
      contact: showContact ? { email: user.email, ipAddress: latest?.ipAddress ?? null } : null,
    },
    from: from.toISOString(),
    days: buildStory({
      from,
      to: now,
      events,
      visits: visits.map((row) => row.day),
      quizzes: quizzes.map((quiz) => ({
        subject: quiz.subjectIds.length > 1 ? `${quiz.subjectIds.length} subjects` : quiz.subject.name,
        isDaily: quiz.isDaily,
        isUtme: quiz.isUtme,
        isReview: quiz.isReview,
        isRetake: quiz.retakeOfAttemptId !== null,
        isMock: quiz.mode === 'MOCK',
        isFirst: quiz.id === firstQuiz?.id,
        startedAt: quiz.startedAt,
        submittedAt: quiz.submittedAt,
        correct: quiz.correctCount,
        total: quiz.totalQuestions,
      })),
    }),
  };
}

// ---------------------------------------------------------------------------
// Problems
// ---------------------------------------------------------------------------

/** The one thing to do about a problem. */
export type Fix = 'RESET' | 'LOGIN' | 'MESSAGE' | 'DETAILS';

type ProblemPerson = {
  id: string;
  name: string;
  whatsapp: string | null;
  times: number;
  lastAt: string;
  /** Why nobody has to act: they got through since, or were sent a reset link. */
  sorted: 'GOT_THROUGH' | 'LINK_SENT' | null;
};

const SIGN_IN_ACTIONS = ['SIGNED_IN', 'SIGNED_IN_GOOGLE', 'PASSWORD_RESET'];
const GETTING_IN = new Set([...SIGN_IN_ACTIONS, 'ACCOUNT_REGISTERED', 'PASSWORD_RESET_REQUESTED']);

/** What has to work for the problem to be over. */
function solvedBy(action: string) {
  if (GETTING_IN.has(action)) return SIGN_IN_ACTIONS;
  if (action === 'CHECKOUT_STARTED' || action === 'PAYMENT_CHECKED') return [action, 'PAYMENT_SUCCEEDED'];
  return [action];
}

function fixFor(action: string, reason: string | null): Fix {
  if (action === 'SIGNED_IN' && /invalid email or password/i.test(reason ?? '')) return 'RESET';
  if (action === 'ACCOUNT_REGISTERED' && /already exists/i.test(reason ?? '')) return 'LOGIN';
  return 'MESSAGE';
}

/**
 * Failed actions by learners and visitors since the start of the Lagos day
 * `days` days back, grouped by what went wrong. Reaching a free limit is not a
 * failure. `open` is what someone should act on; the rest sorted itself out or
 * has been dealt with.
 */
export async function findProblems(days: number, now = new Date()) {
  const from = windowStart(days, now);
  const failures = (
    await prisma.auditLog.findMany({
      where: {
        outcome: 'FAILED',
        createdAt: { gte: from, lte: now },
        OR: [{ actor: learnerWhere }, { actorUserId: null, actorRole: null }],
      },
      select: {
        action: true,
        outcome: true,
        summary: true,
        metadata: true,
        createdAt: true,
        actor: {
          select: {
            id: true,
            name: true,
            learnerProfile: { select: { whatsapp: true } },
            parentProfile: { select: { whatsapp: true } },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: FAILURES_READ,
    })
  ).filter((row) => statusOf(row) !== 402);

  const ids = [...new Set(failures.flatMap((row) => (row.actor ? [row.actor.id] : [])))];
  const [successes, resetLinks] = await Promise.all([
    ids.length
      ? prisma.auditLog.findMany({
          where: { outcome: 'SUCCESS', createdAt: { gte: from }, actorUserId: { in: ids }, action: { notIn: ['PAGE_VIEWED', SENT_TO_LEARNER] } },
          select: { actorUserId: true, action: true, metadata: true, createdAt: true },
        })
      : [],
    ids.length
      ? prisma.auditLog.findMany({
          where: { outcome: 'SUCCESS', createdAt: { gte: from }, action: 'RESET_LINK_SENT', entityId: { in: ids } },
          select: { entityId: true, createdAt: true },
        })
      : [],
  ]);
  const latest = (map: Map<string, Date>, key: string, at: Date) => {
    if (at > (map.get(key) ?? new Date(0))) map.set(key, at);
  };
  const succeededAt = new Map<string, Date>();
  for (const row of successes) {
    latest(succeededAt, `${row.actorUserId} ${row.action}`, row.createdAt);
    latest(succeededAt, `${row.actorUserId} ${requestOf(row).action}`, row.createdAt);
  }
  const linkSentAt = new Map<string, Date>();
  for (const row of resetLinks) latest(linkSentAt, row.entityId, row.createdAt);

  type Group = { title: string; reason: string | null; action: string; visitors: boolean; broken: boolean; rows: typeof failures };
  const groups = new Map<string, Group>();
  for (const row of failures) {
    const { title, reason } = failureWords(row);
    const visitors = row.actor === null;
    // Numbers and ids differ from one failure to the next; the problem is the same.
    const key = [title, (reason ?? '').replace(/\d+/g, '#'), visitors].join('|');
    const group = groups.get(key) ?? { title, reason, action: requestOf(row).action, visitors, broken: false, rows: [] };
    group.rows.push(row);
    group.broken ||= statusOf(row) >= 500;
    groups.set(key, group);
  }

  const problems = [...groups.entries()].map(([key, group]) => {
    const people = new Map<string, ProblemPerson>();
    for (const { actor, createdAt } of group.rows) {
      if (!actor) continue;
      const person = people.get(actor.id);
      if (person) {
        person.times += 1;
        continue;
      }
      // Newest first, so this is the last time it failed.
      const gotThrough = solvedBy(group.action).some((action) => (succeededAt.get(`${actor.id} ${action}`) ?? from) > createdAt);
      const linkSent = GETTING_IN.has(group.action) && (linkSentAt.get(actor.id) ?? from) > createdAt;
      people.set(actor.id, {
        id: actor.id,
        name: actor.name,
        whatsapp: actor.learnerProfile?.whatsapp ?? actor.parentProfile?.whatsapp ?? null,
        times: 1,
        lastAt: createdAt.toISOString(),
        sorted: gotThrough ? 'GOT_THROUGH' : linkSent ? 'LINK_SENT' : null,
      });
    }
    const list = [...people.values()].sort((a, b) => Number(a.sorted !== null) - Number(b.sorted !== null));
    return {
      key,
      title: group.title,
      reason: group.visitors && group.action === 'SIGNED_IN' ? 'No account uses that email' : group.reason,
      action: group.rows[0].action,
      times: group.rows.length,
      lastAt: group.rows[0].createdAt.toISOString(),
      visitors: group.visitors,
      fix: (group.visitors ? 'DETAILS' : fixFor(group.action, group.reason)) as Fix,
      people: list,
      // Nobody can be reached about a visitor's mistake, but a fault on our side is ours to fix.
      open: group.visitors ? group.broken : list.some((person) => !person.sorted),
    };
  });
  problems.sort((a, b) => b.lastAt.localeCompare(a.lastAt));
  return {
    from: from.toISOString(),
    open: problems.filter((problem) => problem.open),
    closed: problems.filter((problem) => !problem.open),
  };
}

// ---------------------------------------------------------------------------
// Today, in one line
// ---------------------------------------------------------------------------

export async function getActivitySummary(now = new Date()) {
  const today = { gte: lagosMidnight(now), lte: now };
  const [activeStudents, quizzes, tutoringActions, problems] = await Promise.all([
    activeLearnerCount(today.gte, now),
    prisma.quizAttempt.count({ where: { submittedAt: today, user: learnerWhere } }),
    prisma.auditLog.count({
      where: { category: AuditCategory.TUTORING, outcome: 'SUCCESS', createdAt: today, actorRole: { in: LEARNER_ROLES }, actor: learnerWhere },
    }),
    findProblems(1, now),
  ]);
  return { activeStudents, quizzes, tutoringActions, problems: problems.open.length };
}
