import { Role } from '@prisma/client';
import { AppError } from '../../lib/http';
import { prisma } from '../../lib/prisma';
import { AuditCategory, recordActivity } from '../audit/audit.service';
import { findAccount } from '../auth/find-account';
import { addBonus, endBonus, lockPlan } from '../billing/pro-bonus';
import { inviteCodeFor } from '../invites/invites.service';
import { createNotification } from '../notifications/notification.service';
import { FRIENDS_PER_REWARD, payingFriends, rewardsFor, syncRewards, verifiedPayment } from './rewards';

/*
 * One SS3 ambassador per school. They share the invite link every learner has;
 * being an ambassador adds free Pro, a list of the friends who joined, and a
 * reward for every 10 who pay (rewards.ts).
 */
const PRO_DAYS = 365;
const FRIENDS_SHOWN = 200;

type Admin = { id: string; role: Role; email: string };

/** "Ada O.": enough for an ambassador to know the friend, without the full name. */
export function shortName(name: string) {
  const [first, ...rest] = name.trim().split(/\s+/);
  const last = rest[rest.length - 1];
  return last ? `${first} ${last[0].toUpperCase()}.` : first;
}

/** What an ambassador sees on their Invite page. Null for everyone else. */
export async function ambassadorView(userId: string) {
  const ambassador = await prisma.ambassador.findUnique({ where: { userId } });
  if (!ambassador || ambassador.endedAt) return null;
  await syncRewards(userId);
  const [paying, friends, rewards] = await Promise.all([
    prisma.user.count({ where: payingFriends(userId) }),
    prisma.user.findMany({
      where: { referredById: userId, isTest: false },
      orderBy: { createdAt: 'desc' },
      take: FRIENDS_SHOWN,
      select: { id: true, name: true, createdAt: true, planPurchases: { where: verifiedPayment, select: { id: true }, take: 1 } },
    }),
    prisma.ambassadorReward.findMany({ where: { userId }, orderBy: { number: 'asc' } }),
  ]);
  return {
    school: ambassador.school,
    paying,
    perReward: FRIENDS_PER_REWARD,
    toNext: FRIENDS_PER_REWARD - (paying % FRIENDS_PER_REWARD),
    friends: friends
      .map(({ id, name, createdAt, planPurchases }) => ({ id, name: shortName(name), joinedAt: createdAt, paid: planPurchases.length > 0 }))
      .sort((a, b) => Number(b.paid) - Number(a.paid)),
    rewards: rewards
      .filter((reward) => isDue(reward, paying))
      .map(({ number, earnedAt, airtimeSentAt }) => ({ number, friends: number * FRIENDS_PER_REWARD, earnedAt, airtimeSentAt })),
  };
}

/** A reward already sent stays; one not sent goes if refunds took the count back down. */
const isDue = (reward: { number: number; airtimeSentAt: Date | null }, paying: number) =>
  reward.airtimeSentAt !== null || reward.number <= rewardsFor(paying);

// ---------------------------------------------------------------------------
// Admin
// ---------------------------------------------------------------------------

export async function listAmbassadors() {
  const rows = await prisma.ambassador.findMany({
    orderBy: [{ endedAt: { sort: 'desc', nulls: 'first' } }, { createdAt: 'desc' }],
    include: {
      user: {
        select: {
          name: true,
          email: true,
          inviteCode: true,
          learnerProfile: { select: { whatsapp: true } },
          parentProfile: { select: { whatsapp: true } },
          ambassadorRewards: { orderBy: { number: 'asc' } },
        },
      },
    },
  });
  const ids = rows.map((row) => row.userId);
  const [joined, paid] = await Promise.all([
    prisma.user.groupBy({ by: ['referredById'], where: { referredById: { in: ids }, isTest: false }, _count: { _all: true } }),
    prisma.user.groupBy({ by: ['referredById'], where: payingFriends(ids), _count: { _all: true } }),
  ]);
  const countOf = (counts: typeof joined, id: string) => counts.find((row) => row.referredById === id)?._count._all ?? 0;
  return {
    perReward: FRIENDS_PER_REWARD,
    ambassadors: rows.map(({ user, ...row }) => {
      const paying = countOf(paid, row.userId);
      return {
        userId: row.userId,
        name: user.name,
        email: user.email,
        whatsapp: user.learnerProfile?.whatsapp ?? user.parentProfile?.whatsapp ?? null,
        school: row.school,
        code: user.inviteCode,
        since: row.createdAt,
        endedAt: row.endedAt,
        joined: countOf(joined, row.userId),
        paying,
        rewards: user.ambassadorRewards
          .filter((reward) => isDue(reward, paying))
          .map(({ number, earnedAt, airtimeSentAt }) => ({ number, earnedAt, airtimeSentAt })),
      };
    }),
  };
}

const log = (admin: Admin, action: string, userId: string, summary: string) =>
  recordActivity({ actor: admin, action, entityType: 'USER', entityId: userId, category: AuditCategory.ADMIN, summary });

export async function addAmbassador(admin: Admin, input: { email: string; school: string }) {
  const learner = await findAccount({ email: input.email.trim().toLowerCase() });
  if (!learner || (learner.role !== Role.STUDENT && learner.role !== Role.PARENT)) {
    throw new AppError(404, 'No learner account uses that email. They need to sign up first.');
  }
  const school = input.school.trim();
  await prisma.$transaction(async (db) => {
    await lockPlan(db, learner.id);
    const before = await db.ambassador.findUnique({ where: { userId: learner.id } });
    if (before && !before.endedAt) throw new AppError(409, `${learner.name} is already an ambassador, for ${before.school}.`);
    await db.ambassador.upsert({
      where: { userId: learner.id },
      create: { userId: learner.id, school, createdById: admin.id },
      update: { school, createdById: admin.id, endedAt: null },
    });
    await addBonus(db, { userId: learner.id, days: PRO_DAYS, source: 'AMBASSADOR' });
  });
  await inviteCodeFor(learner.id);
  log(admin, 'AMBASSADOR_ADDED', learner.id, `Made ${learner.name} the DoLearnn ambassador for ${school}`);
  await createNotification({
    userId: learner.id,
    role: learner.role,
    title: 'You are a DoLearnn ambassador',
    body: `You now speak for DoLearnn at ${school}, and Pro is free for you. Share your link: every ${FRIENDS_PER_REWARD} friends who pay earn you airtime and a certificate.`,
    link: '/student/invite',
  });
  await syncRewards(learner.id);
  return listAmbassadors();
}

/** The free Pro stops today. Friends and rewards already earned stay on record. */
export async function endAmbassador(admin: Admin, userId: string) {
  const ambassador = await prisma.ambassador.findUnique({ where: { userId }, include: { user: { select: { name: true } } } });
  if (!ambassador || ambassador.endedAt) throw new AppError(404, 'This learner is not an ambassador.');
  const now = new Date();
  await prisma.$transaction(async (db) => {
    await lockPlan(db, userId);
    const { count } = await db.ambassador.updateMany({ where: { userId, endedAt: null }, data: { endedAt: now } });
    if (count === 0) return;
    for (const bonus of await db.proBonus.findMany({ where: { userId, source: 'AMBASSADOR', cancelledAt: null, endsAt: { gt: now } } })) {
      await endBonus(db, bonus, now);
    }
  });
  log(admin, 'AMBASSADOR_ENDED', userId, `Ended ${ambassador.user.name}'s time as ambassador for ${ambassador.school}`);
  return listAmbassadors();
}

export async function markAirtimeSent(admin: Admin, userId: string, number: number) {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { name: true, role: true } });
  const paying = await prisma.user.count({ where: payingFriends(userId) });
  if (!user || number > rewardsFor(paying)) throw new AppError(409, 'This reward is no longer due: a friend was refunded.');
  const { count } = await prisma.ambassadorReward.updateMany({
    where: { userId, number, airtimeSentAt: null },
    data: { airtimeSentAt: new Date(), sentById: admin.id },
  });
  if (count > 0) {
    const friends = number * FRIENDS_PER_REWARD;
    log(admin, 'AMBASSADOR_AIRTIME_SENT', userId, `Sent ${user.name} airtime for ${friends} paying friends`);
    await createNotification({
      userId,
      role: user.role,
      title: 'Your airtime has been sent',
      body: `Thank you for bringing ${friends} friends to DoLearnn.`,
      link: '/student/invite',
    });
  }
  return listAmbassadors();
}
