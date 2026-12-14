import { randomUUID } from 'crypto';
import { AccountStatus, AuthProvider, PlanPurchaseStatus, Prisma, QuizAttemptStatus, type LearnerProfile, type User } from '@prisma/client';
import { inboxOf, suggestEmail } from '../../../lib/email-address';
import { AppError } from '../../../lib/http';
import { prisma } from '../../../lib/prisma';
import { AuditCategory, recordActivity, type AuditActor } from '../../audit/audit.service';
import { whatsappDigits } from '../../auth/auth.service';
import { getPlan } from '../../billing/billing.service';
import { currentEnds, lockPlan } from '../../billing/pro-bonus';
import { LEARNER_ROLES } from '../../metrics/learners';
import { clearMetricsCache } from '../../metrics/metrics.service';
import { refreshWatchFlags } from '../../watch/watch.service';

/*
 * One student with two accounts. Merging moves everything the second account
 * has (quizzes, scores, Pro time, payments, messages, activity) to the one that
 * is kept. The second account is not deleted: it is switched off and points at
 * the kept one, so either email signs in to it (auth.service.ts).
 *
 * A new table that belongs to a user must be added here. The test
 * "every table that belongs to a user is dealt with" fails until it is.
 */
type Db = Prisma.TransactionClient;

/** Rows that simply change owner. [table, column] */
const MOVED: Array<[string, string]> = [
  ['QuizAttempt', 'userId'],
  ['ArenaChallenge', 'createdByUserId'],
  ['ArenaEntry', 'userId'],
  ['PlanPurchase', 'userId'],
  ['ProBonus', 'userId'],
  ['Notification', 'userId'],
  ['AuditLog', 'actorUserId'],
  ['QuestionReport', 'userId'],
  ['AdmEligibilityReport', 'userId'],
  ['AdmRecommendationReport', 'userId'],
  ['AdmConversation', 'userId'],
  ['AdmBooking', 'userId'],
  ['AdmReview', 'userId'],
  ['AdmTicket', 'userId'],
  ['AdmEvent', 'userId'],
];

/**
 * Rows an account can have one of (per day, class, school...), with what makes
 * two of them the same. Where the kept account has its own, that one counts and
 * the other stays on the old account.
 */
const MOVED_UNLESS_TAKEN: Array<[string, string]> = [
  ['DailyEntry', 'k."dailyQuizId" = t."dailyQuizId"'],
  ['LiveClassAttendance', 'k."classId" = t."classId"'],
  ['Nudge', 'k."day" = t."day"'],
  ['MessageSend', '(k."broadcastId" = t."broadcastId" OR (k."broadcastId" IS NOT NULL AND t."broadcastId" IS NOT NULL AND k."day" = t."day"))'],
  ['SelfCheck', 'k."weekStart" = t."weekStart"'],
  ['WeeklyGoal', 'TRUE'],
  ['WhyProMoment', 'k."moment" = t."moment"'],
  ['ProCode', 'k."batchId" = t."batchId"'],
  ['Ambassador', 'TRUE'],
  ['AmbassadorReward', 'k."number" = t."number"'],
  ['MockEntry', 'k."eventId" = t."eventId"'],
  ['AdmProfile', 'TRUE'],
  ['AdmSavedInstitution', 'k."institutionId" = t."institutionId"'],
  ['AdmShortlist', 'k."offeringId" = t."offeringId"'],
  ['AdmSavedCourse', 'k."courseId" = t."courseId"'],
];

/** Dealt with one by one below, or only ever an admin's or a teacher's. */
const HANDLED = ['User', 'LearnerProfile', 'ParentProfile', 'UserTopicStat', 'WatchFlag'];
const NOT_A_LEARNERS = ['TeacherProfile', 'AdmConsultant', 'AdmStaff', 'Broadcast', 'AutoMessage', 'AdminAlert'];
export const MERGE_COVERS = new Set([...MOVED, ...MOVED_UNLESS_TAKEN].map(([table]) => table).concat(HANDLED, NOT_A_LEARNERS));

// ---------------------------------------------------------------------------
// Choosing
// ---------------------------------------------------------------------------

const accountSelect = {
  id: true,
  name: true,
  email: true,
  role: true,
  status: true,
  isTest: true,
  googleId: true,
  passwordHash: true,
  createdAt: true,
  mergedIntoId: true,
  learnerProfile: { select: { whatsapp: true } },
  parentProfile: { select: { whatsapp: true } },
  admStaff: { select: { userId: true } },
  admConsultant: { select: { id: true } },
} satisfies Prisma.UserSelect;

async function accountCard(id: string) {
  const user = await prisma.user.findUnique({ where: { id }, select: accountSelect });
  if (!user || !LEARNER_ROLES.some((role) => role === user.role)) throw new AppError(404, 'That student account was not found.');
  const [plan, payments, quizzes, lastSeen] = await Promise.all([
    getPlan(id),
    prisma.planPurchase.count({ where: { userId: id, status: PlanPurchaseStatus.PAID } }),
    prisma.quizAttempt.count({ where: { userId: id, status: QuizAttemptStatus.SUBMITTED } }),
    prisma.auditLog.aggregate({ where: { actorUserId: id }, _max: { createdAt: true } }),
  ]);
  return {
    id,
    name: user.name,
    email: user.email,
    suggestedEmail: suggestEmail(user.email),
    whatsapp: user.learnerProfile?.whatsapp ?? user.parentProfile?.whatsapp ?? null,
    signIn: [user.passwordHash && 'password', user.googleId && 'Google'].filter((way): way is string => Boolean(way)),
    isTest: user.isTest,
    joinedAt: user.createdAt.toISOString(),
    lastSeen: (lastSeen._max.createdAt ?? user.createdAt).toISOString(),
    plan: plan.plan,
    proUntil: plan.proUntil?.toISOString() ?? null,
    payments,
    quizzes,
  };
}
export type AccountCard = Awaited<ReturnType<typeof accountCard>>;

/** Two accounts side by side, the one with more to lose first: that is the one to keep. */
export async function compareAccounts(firstId: string, secondId: string) {
  await assertCanMerge(prisma, firstId, secondId);
  const accounts = await Promise.all([accountCard(firstId), accountCard(secondId)]);
  accounts.sort((a, b) => b.payments - a.payments || b.quizzes - a.quizzes || a.joinedAt.localeCompare(b.joinedAt));
  return { accounts };
}

async function assertCanMerge(db: Db, keepId: string, removeId: string) {
  if (keepId === removeId) throw new AppError(400, 'Choose two different accounts.');
  const users = await db.user.findMany({ where: { id: { in: [keepId, removeId] } }, select: accountSelect });
  const keep = users.find((user) => user.id === keepId);
  const remove = users.find((user) => user.id === removeId);
  if (!keep || !remove || [keep, remove].some((user) => !LEARNER_ROLES.some((role) => role === user.role))) {
    throw new AppError(404, 'That student account was not found.');
  }
  if ([keep, remove].some((user) => user.mergedIntoId)) throw new AppError(409, 'One of these accounts has already been merged.');
  if ([keep, remove].some((user) => user.status !== AccountStatus.ACTIVE)) throw new AppError(409, 'Both accounts must be active.');
  if ([keep, remove].some((user) => user.admStaff || user.admConsultant)) {
    throw new AppError(409, 'One of these accounts belongs to admissions staff or a consultant, so it cannot be merged.');
  }
}

const MAX_SUGGESTED = 20;
export type DuplicateReason = 'WHATSAPP' | 'EMAIL' | 'NAME';

/** Accounts that look like the same student. A suggestion only: two people can share a name, and a family can share a phone. */
export async function findDuplicates() {
  const users = await prisma.user.findMany({
    where: { role: { in: LEARNER_ROLES }, status: AccountStatus.ACTIVE, mergedIntoId: null },
    select: {
      id: true,
      name: true,
      email: true,
      isTest: true,
      createdAt: true,
      learnerProfile: { select: { whatsapp: true } },
      parentProfile: { select: { whatsapp: true } },
    },
    orderBy: { createdAt: 'asc' },
  });
  const groups = new Map<string, typeof users>();
  const add = (key: string, user: (typeof users)[number]) => groups.set(key, [...(groups.get(key) ?? []), user]);
  for (const user of users) {
    const phone = whatsappDigits(user.learnerProfile?.whatsapp ?? user.parentProfile?.whatsapp);
    if (phone) add(`WHATSAPP ${phone}`, user);
    add(`EMAIL ${inboxOf(user.email)}`, user);
    // One word is too little to go on: there are many called Blessing.
    const words = user.name.toLowerCase().split(/\s+/).filter(Boolean).sort();
    if (words.length >= 2) add(`NAME ${words.join(' ')}`, user);
  }

  const pairs = new Map<string, { accounts: Array<{ id: string; name: string; email: string; isTest: boolean; joinedAt: string }>; reasons: DuplicateReason[] }>();
  for (const [key, group] of groups) {
    const [first, ...others] = group;
    for (const other of others) {
      if (first.isTest !== other.isTest) continue;
      const id = [first.id, other.id].sort().join(' ');
      const pair = pairs.get(id) ?? {
        accounts: [first, other].map(({ id: userId, name, email, isTest, createdAt }) => ({ id: userId, name, email, isTest, joinedAt: createdAt.toISOString() })),
        reasons: [],
      };
      pair.reasons.push(key.split(' ')[0] as DuplicateReason);
      pairs.set(id, pair);
    }
  }
  const strength = (pair: { reasons: DuplicateReason[]; accounts: Array<{ isTest: boolean }> }) =>
    pair.reasons.length + (pair.reasons.includes('EMAIL') ? 1 : 0) - (pair.accounts[0].isTest ? 10 : 0);
  return [...pairs.values()].sort((a, b) => strength(b) - strength(a)).slice(0, MAX_SUGGESTED);
}

// ---------------------------------------------------------------------------
// Merging
// ---------------------------------------------------------------------------

const table = (name: string) => Prisma.raw(`"${name}"`);

export type MergeInput = {
  keepId: string;
  removeId: string;
  /** The account whose email our messages go to. Either one signs in. */
  emailFromId: string;
};

export async function mergeAccounts(admin: AuditActor, { keepId, removeId, emailFromId }: MergeInput, now = new Date()) {
  if (emailFromId !== keepId && emailFromId !== removeId) throw new AppError(400, 'Choose the email of one of the two accounts.');

  const { keep, remove } = await prisma.$transaction(
    async (db) => {
      // In one order always, so two admins merging the same pair cannot block each other.
      for (const id of [keepId, removeId].sort()) await lockPlan(db, id);
      await assertCanMerge(db, keepId, removeId);
      const include = { learnerProfile: true, parentProfile: true } as const;
      const kept = await db.user.findUniqueOrThrow({ where: { id: keepId }, include });
      const removed = await db.user.findUniqueOrThrow({ where: { id: removeId }, include });

      await queueProTime(db, keepId, removeId, now);
      await moveInvites(db, keepId, removeId);
      await moveTopicStats(db, keepId, removeId);
      await moveTutoring(db, keepId, removeId);
      // The reasons are worked out again from the joined history.
      await db.watchFlag.updateMany({ where: { userId: removeId, clearedAt: null }, data: { clearedAt: now } });
      await db.watchFlag.updateMany({ where: { userId: removeId }, data: { userId: keepId } });

      for (const [name, column] of MOVED) {
        const owner = Prisma.raw(`"${column}"`);
        await db.$executeRaw`UPDATE ${table(name)} SET ${owner} = ${keepId} WHERE ${owner} = ${removeId}`;
      }
      for (const [name, same] of MOVED_UNLESS_TAKEN) {
        await db.$executeRaw`
          UPDATE ${table(name)} t SET "userId" = ${keepId} WHERE t."userId" = ${removeId}
          AND NOT EXISTS (SELECT 1 FROM ${table(name)} k WHERE k."userId" = ${keepId} AND ${Prisma.raw(same)})`;
      }
      // Both accounts played the same Daily: the second go stays, as a visitor's, so one student is not on the board twice.
      const twice = await db.dailyEntry.findMany({ where: { userId: removeId }, select: { id: true } });
      for (const { id } of twice) await db.dailyEntry.update({ where: { id }, data: { userId: null, guestKey: randomUUID() } });

      await joinProfiles(db, kept, removed);
      await joinUsers(db, kept, removed, emailFromId === removeId);
      return { keep: kept, remove: removed };
    },
    { timeout: 60_000, maxWait: 10_000 },
  );

  clearMetricsCache();
  void refreshWatchFlags().catch((error) => console.error('Students to watch failed:', (error as Error).message));
  recordActivity({
    actor: admin,
    action: 'ACCOUNTS_MERGED',
    entityType: 'USER',
    entityId: keepId,
    category: AuditCategory.ADMIN,
    summary: `Merged two accounts of ${keep.name}`,
    metadata: { keptId: keepId, mergedId: removeId, keptEmail: keep.email, mergedEmail: remove.email, mergedName: remove.name },
  });
  return { account: await accountCard(keepId) };
}

/**
 * Pro time the two accounts have at the same moment would be lost, so what is
 * left of the second account's starts when the kept account's ends.
 */
async function queueProTime(db: Db, keepId: string, removeId: string, now: Date) {
  const keptUntil = (await currentEnds(db, keepId, now)).last;
  if (!keptUntil) return;
  let end: Date = keptUntil;
  const [paid, free] = await Promise.all([
    db.planPurchase.findMany({
      where: { userId: removeId, status: PlanPurchaseStatus.PAID, refundedAt: null, endsAt: { gt: now } },
      select: { id: true, startsAt: true, endsAt: true },
    }),
    db.proBonus.findMany({ where: { userId: removeId, cancelledAt: null, endsAt: { gt: now } }, select: { id: true, startsAt: true, endsAt: true } }),
  ]);
  const rows = [...paid.map((row) => ({ ...row, paid: true })), ...free.map((row) => ({ ...row, paid: false }))]
    .map((row) => ({ ...row, startsAt: row.startsAt ?? now, endsAt: row.endsAt! }))
    .sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
  for (const row of rows) {
    if (row.startsAt < end) {
      const left = row.endsAt.getTime() - Math.max(row.startsAt.getTime(), now.getTime());
      // Time that is already running keeps its start, so the days used are still on record.
      const period = { startsAt: row.startsAt <= now ? row.startsAt : end, endsAt: new Date(end.getTime() + left) };
      if (row.paid) await db.planPurchase.update({ where: { id: row.id }, data: period });
      else await db.proBonus.update({ where: { id: row.id }, data: period });
      end = period.endsAt;
    } else {
      end = row.endsAt;
    }
  }
}

/** The friends each account brought, and the reward given for this student, now belong to the kept account. */
async function moveInvites(db: Db, keepId: string, removeId: string) {
  // One account invited the other: the days stay, but nobody is their own friend.
  const both = [keepId, removeId];
  await db.proBonus.updateMany({ where: { userId: { in: both }, friendId: { in: both } }, data: { friendId: null } });
  await db.user.updateMany({ where: { referredById: removeId, id: { not: keepId } }, data: { referredById: keepId } });
  const own = await db.proBonus.findUnique({ where: { friendId: keepId }, select: { id: true } });
  if (!own) await db.proBonus.updateMany({ where: { friendId: removeId }, data: { friendId: keepId } });
}

/** Answers per topic are added up. */
async function moveTopicStats(db: Db, keepId: string, removeId: string) {
  await db.$executeRaw`
    INSERT INTO "UserTopicStat" ("learnerId", "topicId", "userId", "attempted", "correct", "lastAttemptAt")
    SELECT ${keepId}, "topicId", ${keepId}, "attempted", "correct", "lastAttemptAt" FROM "UserTopicStat" WHERE "learnerId" = ${removeId}
    ON CONFLICT ("learnerId", "topicId") DO UPDATE SET
      "attempted" = "UserTopicStat"."attempted" + EXCLUDED."attempted",
      "correct" = "UserTopicStat"."correct" + EXCLUDED."correct",
      "lastAttemptAt" = GREATEST("UserTopicStat"."lastAttemptAt", EXCLUDED."lastAttemptAt")`;
  await db.userTopicStat.deleteMany({ where: { learnerId: removeId } });
  // Kept under a child's profile on an old parent account.
  await db.userTopicStat.updateMany({ where: { userId: removeId }, data: { userId: keepId } });
}

/** Lessons, requests and payments hang on a tutoring profile, which every account gets empty the first time it is needed. */
async function moveTutoring(db: Db, keepId: string, removeId: string) {
  const from = await db.parentProfile.findUnique({ where: { userId: removeId }, select: { id: true } });
  if (!from) return;
  const unused = {
    assignedTeacherId: null,
    intake: { is: null },
    goals: { none: {} },
    sessions: { none: {} },
    lessonPackages: { none: {} },
    proposals: { none: {} },
    bookingRequests: { none: {} },
    subjectAssignments: { none: {} },
    quizAttempts: { none: {} },
    arenaEntries: { none: {} },
  } satisfies Prisma.StudentWhereInput;
  const used = await db.student.findMany({ where: { parentId: from.id, NOT: unused }, select: { id: true } });
  const payments = await db.payment.count({ where: { parentId: from.id } });
  if (used.length === 0 && payments === 0) return;

  const to = await db.parentProfile.upsert({ where: { userId: keepId }, update: {}, create: { userId: keepId }, select: { id: true } });
  if (used.length > 0) {
    // Otherwise the empty profile would stand in front of the real one.
    await db.student.deleteMany({ where: { parentId: to.id, ...unused } });
    await db.student.updateMany({ where: { id: { in: used.map((row) => row.id) } }, data: { parentId: to.id } });
  }
  await db.payment.updateMany({ where: { parentId: from.id }, data: { parentId: to.id } });
  await db.studentLessonPackage.updateMany({ where: { parentId: from.id }, data: { parentId: to.id } });
  await db.sessionBookingRequest.updateMany({ where: { parentId: from.id }, data: { parentId: to.id } });
}

type WithProfiles = User & { learnerProfile: LearnerProfile | null; parentProfile: { id: string; whatsapp: string | null } | null };

const isBlank = (value: unknown) => value === null || value === undefined || value === '' || (Array.isArray(value) && value.length === 0);

/** What the kept account left blank is filled in from the other. */
async function joinProfiles(db: Db, keep: WithProfiles, remove: WithProfiles) {
  if (remove.learnerProfile) {
    const { id: _id, userId: _userId, createdAt: _createdAt, updatedAt: _updatedAt, guestBaseline, onboardingCompleted, ...details } = remove.learnerProfile;
    const own = keep.learnerProfile;
    const missing = Object.fromEntries(
      Object.entries(details).filter(([field, value]) => !isBlank(value) && isBlank(own?.[field as keyof LearnerProfile])),
    );
    const data = {
      ...missing,
      onboardingCompleted: Boolean(own?.onboardingCompleted || onboardingCompleted),
      ...(guestBaseline !== null && isBlank(own?.guestBaseline) ? { guestBaseline: guestBaseline as Prisma.InputJsonValue } : {}),
    };
    await db.learnerProfile.upsert({ where: { userId: keep.id }, update: data, create: { userId: keep.id, ...data } });
  }
  const whatsapp = remove.parentProfile?.whatsapp;
  if (whatsapp && !keep.parentProfile?.whatsapp) {
    await db.parentProfile.upsert({ where: { userId: keep.id }, update: { whatsapp }, create: { userId: keep.id, whatsapp } });
  }
}

async function joinUsers(db: Db, keep: User, remove: User, useOtherEmail: boolean) {
  // Accounts merged into this one earlier follow it, so an email is always one step from its account.
  await db.user.updateMany({ where: { mergedIntoId: remove.id }, data: { mergedIntoId: keep.id } });

  const passwordHash = keep.passwordHash ?? remove.passwordHash;
  const googleId = keep.googleId ?? remove.googleId;
  const first = remove.createdAt < keep.createdAt ? remove : keep;
  const inviter = [keep.referredById, remove.referredById].find((id) => id && id !== keep.id && id !== remove.id) ?? null;

  // Unique values leave the old account before the kept one takes them.
  await db.user.update({
    where: { id: remove.id },
    data: {
      mergedIntoId: keep.id,
      status: AccountStatus.DEACTIVATED,
      tokenVersion: { increment: 1 },
      failedSignIns: 0,
      emailRemindersOff: true,
      referredById: null,
      ...(keep.googleId ? {} : { googleId: null }),
      ...(keep.nickname ? {} : { nickname: null }),
      ...(keep.inviteCode ? {} : { inviteCode: null }),
      ...(useOtherEmail ? { email: `${randomUUID()}@swap.invalid` } : {}),
    },
  });
  await db.user.update({
    where: { id: keep.id },
    data: {
      email: useOtherEmail ? remove.email : keep.email,
      passwordHash,
      googleId,
      authProvider: passwordHash && googleId ? AuthProvider.BOTH : googleId ? AuthProvider.GOOGLE : AuthProvider.EMAIL,
      mustChangePassword: keep.passwordHash ? keep.mustChangePassword : remove.mustChangePassword,
      nickname: keep.nickname ?? remove.nickname,
      inviteCode: keep.inviteCode ?? remove.inviteCode,
      referredById: inviter,
      // Asking us to stop, or to be hidden, counts whichever account they asked from.
      emailRemindersOff: keep.emailRemindersOff || remove.emailRemindersOff,
      hideFromLeaderboard: keep.hideFromLeaderboard || remove.hideFromLeaderboard,
      isTest: keep.isTest && remove.isTest,
      // They joined when the first account was made, and that is how they found us.
      createdAt: first.createdAt,
      signupSource: first.signupSource,
      utmSource: first.utmSource,
      utmMedium: first.utmMedium,
      utmCampaign: first.utmCampaign,
      signupReferrer: first.signupReferrer,
      signupLandingPath: first.signupLandingPath,
      signupDevice: first.signupDevice,
    },
  });
  if (useOtherEmail) await db.user.update({ where: { id: remove.id }, data: { email: keep.email } });
}
