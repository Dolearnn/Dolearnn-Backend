// Must come first: it points the app at the test database.
import { integrationEnabled as enabled } from '../quiz/integration-test-env';
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, mock, test } from 'node:test';
import { AccountStatus, PaymentGateway, PlanProduct, Role, type User } from '@prisma/client';
import { env } from '../../config/env';
import { prisma } from '../../lib/prisma';
import { registerSchema } from '../auth/auth.schemas';
import { registerAccount } from '../auth/auth.service';
import { listProLearners } from '../classes/classes.service';
import { inviteCodeFor } from '../invites/invites.service';
import { loadObservations } from '../metrics/observations';
import { paidUntil } from '../watch/watch.detect';
import { getPlan, handlePaystackEvent, listPlanPurchases, recordOfflinePurchase, refundPurchase } from './billing.service';
import { giveMissedRewards, inviteSummary, rewardInviter } from './pro-bonus';
import { sendRenewalReminders } from './renewal-reminders';

/*
 * The invite rewards (P3-3): the friend gets 7 days on signing up, the inviter
 * 7 days once, when the friend's payment is verified.
 *
 *   QUIZ_TEST_DATABASE_URL=postgresql://.../quiz_test npx tsx --test src/features/billing/pro-bonus.integration.test.ts
 */

const EMAIL = '@bonus.test';
const DAY = 24 * 60 * 60 * 1000;
const suspended = Object.values(AccountStatus).find((status) => status !== AccountStatus.ACTIVE)!;
let seq = 0;

const daysFromNow = (date: Date | null | undefined) => (date ? Math.round((date.getTime() - Date.now()) / DAY) : null);

async function signUp(name: string, ref?: string): Promise<User> {
  const email = `${name.toLowerCase()}-${(seq += 1)}${EMAIL}`;
  await registerAccount(
    registerSchema.parse({ name, email, password: 'a-long-Passw0rd', source: ref ? { utmSource: 'invite', ref } : undefined }),
  );
  return prisma.user.findUniqueOrThrow({ where: { email } });
}

async function pair() {
  const inviter = await signUp('Inviter');
  const friend = await signUp('Friend', await inviteCodeFor(inviter.id));
  return { inviter, friend };
}

const rewardFor = (friend: User) => prisma.proBonus.findUnique({ where: { friendId: friend.id } });

describe('free days from invites', { skip: !enabled }, () => {
  let admin: User;
  const pay = (user: User, amount = 7000) =>
    recordOfflinePurchase(admin, { email: user.email, product: PlanProduct.PRO_MONTH, bankReference: `BONUS${(seq += 1)}X`, amount });
  const clear = () => prisma.user.deleteMany({ where: { email: { endsWith: EMAIL } } });

  before(async () => {
    await clear();
    await prisma.billingSettings.upsert({ where: { id: 'default' }, create: { id: 'default' }, update: { cycleStartsAt: null, graceDays: 3 } });
    admin = await prisma.user.create({ data: { email: `admin${EMAIL}`, name: 'Admin', role: Role.ADMIN } });
  });
  beforeEach(() => prisma.user.deleteMany({ where: { email: { endsWith: EMAIL }, role: Role.STUDENT } }));
  after(async () => {
    await clear();
    await prisma.$disconnect();
  });

  test('a friend gets 7 days on signing up; the inviter gets nothing yet', async () => {
    const { inviter, friend } = await pair();
    const plan = await getPlan(friend.id);
    assert.deepEqual([plan.plan, plan.free, daysFromNow(plan.proUntil)], ['PRO', true, 7]);
    assert.equal((await getPlan(inviter.id)).plan, 'FREE');
    assert.equal(await rewardInviter(friend.id), null, 'no payment, no reward');
    assert.deepEqual(await inviteSummary(inviter.id), { joined: 1, paid: 0, daysEarned: 0, daysEach: 7 });
    assert.equal((await getPlan((await signUp('Nobody', 'ZZZZZZZ')).id)).plan, 'FREE', 'a wrong code gives nothing');
    assert.equal((await getPlan(friend.id, new Date(Date.now() + 7.1 * DAY))).plan, 'FREE', 'over after 7 days, with no grace');
  });

  test('a verified payment rewards the inviter once, however often the friend pays', async () => {
    const { inviter, friend } = await pair();
    const purchase = await pay(friend);
    assert.deepEqual([daysFromNow(purchase.startsAt), daysFromNow(purchase.endsAt)], [7, 37], 'paid time starts after the free days');
    const plan = await getPlan(inviter.id);
    assert.deepEqual([plan.plan, plan.free, daysFromNow(plan.proUntil)], ['PRO', true, 7]);
    await pay(friend);
    await Promise.all([rewardInviter(friend.id), rewardInviter(friend.id)]);
    assert.deepEqual(await inviteSummary(inviter.id), { joined: 1, paid: 1, daysEarned: 7, daysEach: 7 });
    assert.equal(await prisma.notification.count({ where: { userId: inviter.id, title: 'You earned 7 free days of Pro' } }), 1);
  });

  test('a payment recorded at ₦0, or by a friend of a suspended learner, earns nothing', async () => {
    const { friend } = await pair();
    await pay(friend, 0);
    assert.equal(await rewardFor(friend), null);
    const other = await pair();
    await prisma.user.update({ where: { id: other.inviter.id }, data: { status: suspended } });
    await pay(other.friend);
    assert.equal(await rewardFor(other.friend), null);
  });

  test('with Paystack: nothing on a failed or short payment, one reward when the success arrives twice', async (t) => {
    const { friend } = await pair();
    const { PAYSTACK_SECRET_KEY: key } = env;
    Object.assign(env, { PAYSTACK_SECRET_KEY: 'sk_for_this_test' });
    let answer = { status: 'failed', amount: 700_000 };
    const reference = `BONUS-${friend.id}`;
    const fetchMock = mock.method(globalThis, 'fetch', async () =>
      Response.json({ status: true, data: { reference, currency: 'NGN', channel: 'card', paid_at: new Date().toISOString(), ...answer } }),
    );
    t.after(() => {
      fetchMock.mock.restore();
      Object.assign(env, { PAYSTACK_SECRET_KEY: key });
    });
    await prisma.planPurchase.create({
      data: { userId: friend.id, product: PlanProduct.PRO_MONTH, amount: 7000, days: 30, reference, gateway: PaymentGateway.PAYSTACK },
    });
    const webhook = () => handlePaystackEvent({ event: 'charge.success', data: { reference } });

    await webhook();
    assert.equal(await rewardFor(friend), null, 'failed');
    answer = { status: 'success', amount: 100 };
    await webhook();
    assert.equal(await rewardFor(friend), null, 'less than the price');
    answer = { status: 'success', amount: 700_000 };
    await Promise.all([webhook(), webhook()]);
    const reward = await rewardFor(friend);
    assert.equal(daysFromNow(reward?.endsAt), 7);
  });

  test('the inviter’s days wait behind the Pro they paid for', async () => {
    const { inviter, friend } = await pair();
    await pay(inviter);
    await pay(friend);
    const reward = await rewardFor(friend);
    assert.deepEqual([daysFromNow(reward?.startsAt), daysFromNow(reward?.endsAt)], [30, 37]);
    const plan = await getPlan(inviter.id);
    assert.deepEqual([plan.free, plan.product, daysFromNow(plan.proUntil)], [false, 'PRO_MONTH', 37]);
    assert.equal(daysFromNow((await paidUntil()).get(inviter.id)), 37);
  });

  test('a refund takes the reward back; paying again earns it again', async () => {
    const { inviter, friend } = await pair();
    const purchase = await pay(friend);
    await refundPurchase(admin, purchase.id, { reason: 'Paid by mistake' });
    assert.equal((await getPlan(inviter.id)).plan, 'FREE');
    assert.equal((await inviteSummary(inviter.id)).daysEarned, 0);
    assert.equal((await getPlan(friend.id)).plan, 'PRO', 'the friend keeps their own 7 days');
    await giveMissedRewards();
    assert.equal((await getPlan(inviter.id)).plan, 'FREE', 'a refunded payment is never rewarded later');
    await pay(friend);
    assert.equal((await getPlan(inviter.id)).plan, 'PRO');
  });

  test('a refund never leaves a hole in time the inviter paid for', async () => {
    const { inviter, friend } = await pair();
    const purchase = await pay(friend);
    const own = await pay(inviter); // queued behind the 7 free days
    await refundPurchase(admin, purchase.id, { reason: 'Paid by mistake' });
    assert.equal((await getPlan(inviter.id)).plan, 'PRO');
    assert.equal(daysFromNow(own.startsAt), 7);
  });

  test('when the inviter’s own payment is refunded, waiting free days start now', async () => {
    const { inviter, friend } = await pair();
    const own = await pay(inviter);
    await pay(friend);
    await refundPurchase(admin, own.id, { reason: 'Changed their mind' });
    const plan = await getPlan(inviter.id);
    assert.deepEqual([plan.plan, plan.free, daysFromNow(plan.proUntil)], ['PRO', true, 7]);
  });

  test('a reward missed by a restart is given later', async () => {
    const { inviter, friend } = await pair();
    await pay(friend);
    await prisma.proBonus.delete({ where: { friendId: friend.id } });
    assert.equal((await giveMissedRewards()).sent, 1);
    assert.equal((await giveMissedRewards()).sent, 0);
    assert.equal((await inviteSummary(inviter.id)).paid, 1);
  });

  test('free days open live classes but are never counted as money', async () => {
    const before = await listPlanPurchases({ take: 100 });
    const { friend } = await pair();
    assert.ok((await listProLearners()).some((user) => user.id === friend.id));
    const report = await listPlanPurchases({ take: 100 });
    assert.deepEqual([report.figures, report.purchases.length], [before.figures, before.purchases.length]);
    const period = { from: new Date(Date.now() - DAY), to: new Date(Date.now() + DAY) };
    const { observations } = await loadObservations(period);
    assert.ok(observations.newSignups.some((row) => row.userId === friend.id));
    const paid30 = await prisma.planPurchase.count({ where: { userId: friend.id } });
    assert.equal(paid30, 0);
  });

  test('a learner on free days hears once, the day before they end, with no talk of renewing', async () => {
    const { friend } = await pair();
    const noon = (days: number) => new Date(new Date(Date.now() + days * DAY).setUTCHours(11, 0, 0, 0));
    const end = (await getPlan(friend.id)).proUntil!;
    const endDay = Math.round((new Date(end.getTime() + 3_600_000).setUTCHours(0, 0, 0, 0) - new Date(Date.now() + 3_600_000).setUTCHours(0, 0, 0, 0)) / DAY);
    const heard = async (days: number) => {
      const { planned } = await sendRenewalReminders({ now: noon(days), dryRun: true });
      return planned.filter((row) => row.email === friend.email).map((row) => row.stage);
    };
    for (const days of [1, 2, 3, 4, 5]) assert.deepEqual(await heard(days), [], `day ${days}`);
    assert.deepEqual(await heard(endDay - 1), ['FREE_DAYS']);
    assert.deepEqual(await heard(endDay + 1), []);
    await sendRenewalReminders({ now: noon(endDay - 1) });
    const sent = await prisma.notification.findMany({ where: { userId: friend.id, title: { contains: 'end tomorrow' } } });
    assert.equal(sent.length, 1);
    assert.doesNotMatch(sent[0].body, /renew/i);
    assert.deepEqual(await heard(endDay - 1), [], 'only once');
  });
});
