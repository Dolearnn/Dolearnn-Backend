import { PlanPurchaseStatus, type Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { raiseAdminAlert } from '../alerts/alerts.service';
import { createNotification } from '../notifications/notification.service';

/*
 * What an ambassador earns: airtime and a certificate for every 10 friends who
 * pay for Pro. A friend counts once, and stops counting if they are refunded.
 */
export const FRIENDS_PER_REWARD = 10;

export const verifiedPayment = { status: PlanPurchaseStatus.PAID, refundedAt: null, amount: { gt: 0 } };

/** Friends of this ambassador (or these) who have paid and not been refunded. Test accounts never count. */
export const payingFriends = (inviter: string | string[]) =>
  ({
    referredById: Array.isArray(inviter) ? { in: inviter } : inviter,
    isTest: false,
    planPurchases: { some: verifiedPayment },
  }) satisfies Prisma.UserWhereInput;

export const rewardsFor = (paying: number) => Math.floor(paying / FRIENDS_PER_REWARD);

/** Records rewards that have been reached. Safe to call at any time: each is given once. */
export async function syncRewards(userId: string) {
  const ambassador = await prisma.ambassador.findUnique({ where: { userId }, include: { user: { select: { name: true, role: true } } } });
  if (!ambassador || ambassador.endedAt) return 0;
  const reached = rewardsFor(await prisma.user.count({ where: payingFriends(userId) }));
  if (reached === 0) return 0;
  const { count } = await prisma.ambassadorReward.createMany({
    data: Array.from({ length: reached }, (_, index) => ({ userId, number: index + 1 })),
    skipDuplicates: true,
  });
  if (count === 0) return 0;

  const friends = reached * FRIENDS_PER_REWARD;
  await createNotification({
    userId,
    role: ambassador.user.role,
    title: `${friends} friends are on Pro because of you`,
    body: 'You have earned airtime and a certificate. The certificate is ready now, and we will send the airtime to your WhatsApp number.',
    link: '/student/invite',
  });
  await raiseAdminAlert({
    kind: 'AMBASSADOR_REWARD',
    key: `ambassador:${userId}:${reached}`,
    title: `${ambassador.user.name} reached ${friends} paying friends`,
    body: `Ambassador at ${ambassador.school}. Send their airtime, then mark it sent.`,
    link: '/admin/growth/ambassadors',
  });
  return count;
}

/** After a payment: the ambassador who invited this friend may have earned a reward. Never throws. */
export async function rewardAmbassadorOf(friendId: string) {
  try {
    const friend = await prisma.user.findUnique({ where: { id: friendId }, select: { referredById: true } });
    if (friend?.referredById) await syncRewards(friend.referredById);
  } catch (error) {
    console.error('Could not check the ambassador reward:', (error as Error).message);
  }
}
