import { AccountStatus, PlanPurchaseStatus, Prisma, Role, type ProBonus, type User } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { AuditCategory, recordActivity } from '../audit/audit.service';
import { createNotification } from '../notifications/notification.service';
import { rewardAmbassadorOf, verifiedPayment } from '../ambassadors/rewards';

/*
 * Pro time nobody paid for at the checkout. Most of it is free days from invites:
 *   - the friend gets them on signing up with a learner's link;
 *   - the inviter gets them when that friend's first payment is verified,
 *     once per friend, added after any Pro they already have.
 * A school's code and an ambassador's free Pro are kept here too, each with its
 * own `source`. None of them are payments, so they live in their own table and
 * never reach the revenue, payer or renewal figures.
 */
export type BonusSource = 'INVITE' | 'CODE' | 'AMBASSADOR';

export const INVITE_DAYS = 7;

const DAY_MS = 24 * 60 * 60 * 1000;
const CATCH_UP_WITHIN_DAYS = 30;

type Db = Prisma.TransactionClient;

const plusDays = (from: Date, days: number) => new Date(from.getTime() + days * DAY_MS);

const dateText = (date: Date) =>
  date.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Africa/Lagos' });

/** Changes to one learner's Pro time happen one at a time, so two never overlap. */
export async function lockPlan(db: Db, userId: string) {
  await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${userId}))`;
}

/** When the Pro a learner has now runs out, paid and free. Null where there is none. */
export async function currentEnds(db: Db, userId: string, now: Date) {
  const [paid, free] = await Promise.all([
    db.planPurchase.aggregate({
      where: { userId, status: PlanPurchaseStatus.PAID, refundedAt: null, endsAt: { gt: now } },
      _max: { endsAt: true },
    }),
    db.proBonus.aggregate({ where: { userId, cancelledAt: null, endsAt: { gt: now } }, _max: { endsAt: true } }),
  ]);
  const ends = [paid._max.endsAt, free._max.endsAt].filter((end): end is Date => end !== null);
  return { paid: paid._max.endsAt, last: ends.length > 0 ? new Date(Math.max(...ends.map(Number))) : null };
}

/** The free days a new account starts with, saved together with the account. */
export function welcomeDays(now = new Date()) {
  return { create: { days: INVITE_DAYS, startsAt: now, endsAt: plusDays(now, INVITE_DAYS) } };
}

/** Tells a new learner about the free days. */
export async function announceWelcomeDays(user: Pick<User, 'id' | 'role'>) {
  await createNotification({
    userId: user.id,
    role: user.role,
    title: `You have ${INVITE_DAYS} free days of Pro`,
    body: `A friend invited you, so Pro is on until ${dateText(plusDays(new Date(), INVITE_DAYS))}: unlimited quizzes, full UTME papers and live classes. There is nothing to pay and nothing renews.`,
    link: '/student/plan',
  }).catch((error) => console.error('Could not announce the free days:', (error as Error).message));
}

/**
 * Gives the inviter their days once a friend's payment is verified. Safe to
 * call again for the same friend: they count once, however often they pay.
 * Never throws, because a payment must go through whatever happens here.
 */
export async function rewardInviter(friendId: string) {
  // An inviter who is an ambassador may have reached their next 10 friends.
  void rewardAmbassadorOf(friendId);
  try {
    return await giveReward(friendId);
  } catch (error) {
    console.error('Could not give the invite reward:', (error as Error).message);
    return null;
  }
}

async function giveReward(friendId: string) {
  const friend = await prisma.user.findUnique({
    where: { id: friendId },
    select: { name: true, referredBy: { select: { id: true, role: true, status: true, name: true } } },
  });
  const inviter = friend?.referredBy;
  if (!inviter || inviter.id === friendId || inviter.status !== AccountStatus.ACTIVE) return null;
  if (inviter.role !== Role.STUDENT && inviter.role !== Role.PARENT) return null;

  const bonus = await prisma.$transaction(async (db) => {
    await lockPlan(db, inviter.id);
    if ((await db.planPurchase.count({ where: { userId: friendId, ...verifiedPayment } })) === 0) return null;
    // A cancelled one means the friend's earlier payment was refunded, and they have now paid again.
    const before = await db.proBonus.findUnique({ where: { friendId } });
    if (before && !before.cancelledAt) return null;

    const now = new Date();
    const startsAt = (await currentEnds(db, inviter.id, now)).last ?? now;
    const period = { days: INVITE_DAYS, startsAt, endsAt: plusDays(startsAt, INVITE_DAYS), cancelledAt: null, createdAt: now };
    return db.proBonus.upsert({ where: { friendId }, create: { userId: inviter.id, friendId, ...period }, update: period });
  });
  if (!bonus) return null;

  recordActivity({
    actor: null,
    action: 'INVITE_REWARDED',
    entityType: 'USER',
    entityId: inviter.id,
    category: AuditCategory.PAYMENTS,
    summary: `${inviter.name} got ${INVITE_DAYS} free days of Pro: ${friend.name}, who they invited, paid`,
    metadata: { friendId, endsAt: bonus.endsAt.toISOString() },
  });
  await createNotification({
    userId: inviter.id,
    role: inviter.role,
    title: `You earned ${INVITE_DAYS} free days of Pro`,
    body: `A friend you invited has paid for Pro. Your Pro now runs to ${dateText(bonus.endsAt)}. Thank you for sharing DoLearnn!`,
    link: '/student/invite',
  }).catch((error) => console.error('Could not announce the invite reward:', (error as Error).message));
  return bonus;
}

/** Rewards that were missed because the server restarted just after a payment. */
export async function giveMissedRewards(now = new Date()) {
  const friends = await prisma.user.findMany({
    where: {
      referredBy: { is: { status: AccountStatus.ACTIVE, role: { in: [Role.STUDENT, Role.PARENT] } } },
      planPurchases: { some: { ...verifiedPayment, paidAt: { gte: plusDays(now, -CATCH_UP_WITHIN_DAYS) } } },
    },
    select: { id: true },
  });
  const done = await prisma.proBonus.findMany({
    where: { friendId: { in: friends.map((friend) => friend.id) }, cancelledAt: null },
    select: { friendId: true },
  });
  const rewarded = new Set(done.map((row) => row.friendId));
  let sent = 0;
  for (const friend of friends) if (!rewarded.has(friend.id) && (await rewardInviter(friend.id))) sent += 1;
  return { sent };
}

/**
 * A refunded payment no longer counts, so the inviter's days from it stop.
 * Days already used, or with more Pro queued behind them, are left alone:
 * taking those back would leave a hole in time the inviter has paid for.
 */
export async function takeBackReward(friendId: string) {
  const reward = await prisma.proBonus.findUnique({ where: { friendId }, select: { userId: true } });
  if (!reward) return false;
  return prisma.$transaction(async (db) => {
    await lockPlan(db, reward.userId);
    const now = new Date();
    const bonus = await db.proBonus.findUnique({ where: { friendId } });
    if (!bonus || bonus.cancelledAt || bonus.endsAt <= now) return false;
    if ((await db.planPurchase.count({ where: { userId: friendId, ...verifiedPayment } })) > 0) return false;
    const last = (await currentEnds(db, reward.userId, now)).last;
    if (last && last > bonus.endsAt) return false;
    await db.proBonus.update({ where: { friendId }, data: { cancelledAt: now } });
    return true;
  });
}

/**
 * After a refund, free days that were waiting behind the refunded time start
 * now instead. Does nothing while other paid time is still running or queued.
 */
export async function bringBonusesForward(db: Db, userId: string, now: Date) {
  if ((await currentEnds(db, userId, now)).paid) return;
  const bonuses = await db.proBonus.findMany({
    where: { userId, cancelledAt: null, endsAt: { gt: now } },
    orderBy: { startsAt: 'asc' },
  });
  let from = now;
  for (const bonus of bonuses) {
    if (bonus.startsAt > from) {
      const endsAt = plusDays(from, bonus.days);
      await db.proBonus.update({ where: { id: bonus.id }, data: { startsAt: from, endsAt } });
      from = endsAt;
    } else {
      from = bonus.endsAt;
    }
  }
}

/** Adds Pro time after whatever the learner already has. Call inside a transaction, after lockPlan. */
export async function addBonus(db: Db, input: { userId: string; days: number; source: BonusSource; countFrom?: Date | null }, now = new Date()) {
  const current = await currentEnds(db, input.userId, now);
  const startsAt = current.last ?? now;
  // As with a payment made before the first class cycle: Pro is on at once, the days count from the cycle.
  const from = !current.paid && input.countFrom && input.countFrom > startsAt ? input.countFrom : startsAt;
  return db.proBonus.create({
    data: { userId: input.userId, source: input.source, days: input.days, startsAt, endsAt: plusDays(from, input.days) },
  });
}

/** Stops a bonus now. Pro time waiting behind it, paid or free, moves up so none is lost. */
export async function endBonus(db: Db, bonus: ProBonus, now = new Date()) {
  if (bonus.cancelledAt || bonus.endsAt <= now) return;
  const started = bonus.startsAt <= now;
  const left = bonus.endsAt.getTime() - (started ? now : bonus.startsAt).getTime();
  // Days already used stay on record.
  await db.proBonus.update({ where: { id: bonus.id }, data: started ? { endsAt: now } : { cancelledAt: now } });
  const waiting = { userId: bonus.userId, startsAt: { gte: bonus.endsAt } };
  const earlier = (date: Date) => new Date(date.getTime() - left);
  for (const row of await db.planPurchase.findMany({ where: { ...waiting, status: PlanPurchaseStatus.PAID, refundedAt: null } })) {
    await db.planPurchase.update({ where: { id: row.id }, data: { startsAt: earlier(row.startsAt!), endsAt: earlier(row.endsAt!) } });
  }
  for (const row of await db.proBonus.findMany({ where: { ...waiting, cancelledAt: null } })) {
    await db.proBonus.update({ where: { id: row.id }, data: { startsAt: earlier(row.startsAt), endsAt: earlier(row.endsAt) } });
  }
}

export type InviteSummary = { joined: number; paid: number; daysEarned: number; daysEach: number };

/** What a learner's invites have brought so far. */
export async function inviteSummary(userId: string): Promise<InviteSummary> {
  const [joined, rewards] = await Promise.all([
    prisma.user.count({ where: { referredById: userId } }),
    prisma.proBonus.aggregate({
      where: { userId, friendId: { not: null }, cancelledAt: null },
      _count: { _all: true },
      _sum: { days: true },
    }),
  ]);
  return { joined, paid: rewards._count._all, daysEarned: rewards._sum.days ?? 0, daysEach: INVITE_DAYS };
}
