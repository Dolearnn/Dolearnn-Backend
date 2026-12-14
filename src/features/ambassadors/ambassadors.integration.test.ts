// Must come first: it points the app at the test database.
import { integrationEnabled as enabled } from '../quiz/integration-test-env';
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { PlanProduct, Role, type User } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { getPlan, recordOfflinePurchase, refundPurchase } from '../billing/billing.service';
import { addAmbassador, ambassadorView, endAmbassador, listAmbassadors, markAirtimeSent, shortName } from './ambassadors.service';
import { syncRewards } from './rewards';

/*
 * Ambassadors (M-3): they see their paying friends, and earn airtime and a
 * certificate for every 10.
 *
 *   QUIZ_TEST_DATABASE_URL=postgresql://.../quiz_test npx tsx --test src/features/ambassadors/ambassadors.integration.test.ts
 */

const EMAIL = '@ambassador.test';
const DAY = 24 * 60 * 60 * 1000;
let seq = 0;

const daysFromNow = (date: Date | null | undefined) => (date ? Math.round((date.getTime() - Date.now()) / DAY) : null);

test('friends are shown by first name and one letter', () => {
  assert.equal(shortName('Ada Grace Okafor'), 'Ada O.');
  assert.equal(shortName(' Tunde '), 'Tunde');
});

describe('ambassadors', { skip: !enabled }, () => {
  let admin: User;
  let star: User;
  const person = (name: string, change = {}) =>
    prisma.user.create({ data: { email: `p${(seq += 1)}${EMAIL}`, name, role: Role.STUDENT, ...change } });
  const friend = (change = {}) => person('Bola Friend', { referredById: star.id, ...change });
  const pay = (user: User, amount = 7000) =>
    recordOfflinePurchase(admin, { email: user.email, product: PlanProduct.PRO_MONTH, bankReference: `AMB${(seq += 1)}X`, amount });
  const clear = () => prisma.user.deleteMany({ where: { email: { endsWith: EMAIL } } });
  const mine = async () => (await listAmbassadors()).ambassadors.find((row) => row.userId === star.id)!;

  before(() => prisma.billingSettings.upsert({ where: { id: 'default' }, create: { id: 'default' }, update: { cycleStartsAt: null, graceDays: 3 } }));
  beforeEach(async () => {
    await clear();
    await prisma.adminAlert.deleteMany({ where: { kind: 'AMBASSADOR_REWARD' } });
    admin = await prisma.user.create({ data: { email: `admin${EMAIL}`, name: 'Admin', role: Role.ADMIN } });
    star = await person('Ada Okafor');
  });
  after(async () => {
    await clear();
    await prisma.adminAlert.deleteMany({ where: { kind: 'AMBASSADOR_REWARD' } });
    await prisma.$disconnect();
  });

  test('free Pro from the day they start, and only they see the dashboard', async () => {
    assert.equal(await ambassadorView(star.id), null);
    await addAmbassador(admin, { email: star.email, school: 'Test College' });
    const plan = await getPlan(star.id);
    assert.deepEqual([plan.plan, plan.freeFrom, daysFromNow(plan.proUntil)], ['PRO', 'AMBASSADOR', 365]);
    assert.equal((await ambassadorView(star.id))?.school, 'Test College');
    await assert.rejects(addAmbassador(admin, { email: star.email, school: 'Other' }), /already an ambassador/);
    await assert.rejects(addAmbassador(admin, { email: `nobody${EMAIL}`, school: 'Other' }), /sign up first/);
  });

  test('sees who joined and who paid; free payments, refunds and test accounts do not count', async () => {
    await addAmbassador(admin, { email: star.email, school: 'Test College' });
    const [paid, free, refunded, staff] = [await friend(), await friend(), await friend(), await friend({ isTest: true })];
    await pay(paid);
    await pay(paid);
    await pay(free, 0);
    await refundPurchase(admin, (await pay(refunded)).id, { reason: 'Asked for it' });
    await pay(staff);

    const view = (await ambassadorView(star.id))!;
    assert.deepEqual([view.paying, view.toNext, view.friends.length], [1, 9, 3]);
    assert.deepEqual([view.friends[0].id, view.friends[0].name, view.friends[0].paid], [paid.id, 'Bola F.', true]);
    assert.ok(!JSON.stringify(view).includes('@'), 'no email addresses');
    const row = await mine();
    assert.deepEqual([row.joined, row.paying], [3, 1]);
  });

  test('every 10 paying friends is one reward, told once, and marked sent once', async () => {
    await addAmbassador(admin, { email: star.email, school: 'Test College' });
    const friends: User[] = [];
    for (let i = 0; i < 10; i += 1) friends.push(await friend());
    for (const user of friends.slice(0, 9)) await pay(user);
    assert.equal((await ambassadorView(star.id))!.rewards.length, 0);

    const last = await pay(friends[9]);
    // The payment records it in the background; a second look must not repeat it.
    await Promise.all([syncRewards(star.id), syncRewards(star.id)]);
    assert.deepEqual((await ambassadorView(star.id))!.rewards.map((row) => [row.number, row.friends, row.airtimeSentAt]), [[1, 10, null]]);
    assert.equal(await prisma.adminAlert.count({ where: { kind: 'AMBASSADOR_REWARD' } }), 1);

    // A refund takes it back while the airtime has not gone out.
    await refundPurchase(admin, last.id, { reason: 'Asked for it' });
    assert.equal((await ambassadorView(star.id))!.rewards.length, 0);
    await assert.rejects(markAirtimeSent(admin, star.id, 1), /no longer due/);

    await pay(friends[9]);
    await markAirtimeSent(admin, star.id, 1);
    await markAirtimeSent(admin, star.id, 1);
    assert.equal(await prisma.notification.count({ where: { userId: star.id, title: 'Your airtime has been sent' } }), 1);
    assert.ok((await mine()).rewards[0].airtimeSentAt);
  });

  test('ending it stops the free Pro and keeps time they paid for', async () => {
    await addAmbassador(admin, { email: star.email, school: 'Test College' });
    await pay(star);
    assert.equal(daysFromNow((await getPlan(star.id)).proUntil), 395);
    await endAmbassador(admin, star.id);
    const plan = await getPlan(star.id, new Date(Date.now() + 1000));
    assert.deepEqual([plan.plan, plan.free, daysFromNow(plan.proUntil)], ['PRO', false, 30]);
    assert.equal(await ambassadorView(star.id), null);
    // And they can be asked back.
    await addAmbassador(admin, { email: star.email, school: 'Test College' });
    assert.equal((await mine()).endedAt, null);
  });
});
