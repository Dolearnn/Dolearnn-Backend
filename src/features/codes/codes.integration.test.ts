// Must come first: it points the app at the test database.
import { integrationEnabled as enabled } from '../quiz/integration-test-env';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { PlanProduct, Role, type User } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { getPlan, recordOfflinePurchase } from '../billing/billing.service';
import { cancelUnused, createBatch, getBatch, listBatches, normaliseCode, redeemCode } from './codes.service';

/*
 * Pro codes sold to a school (M-3).
 *
 *   QUIZ_TEST_DATABASE_URL=postgresql://.../quiz_test npx tsx --test src/features/codes/codes.integration.test.ts
 */

const EMAIL = '@codes.test';
const DAY = 24 * 60 * 60 * 1000;
let seq = 0;

const daysFromNow = (date: Date | null | undefined) => (date ? Math.round((date.getTime() - Date.now()) / DAY) : null);

test('spaces, dashes and small letters do not matter', () => {
  assert.equal(normaliseCode(' abcd-efgh '), 'ABCDEFGH');
});

describe('Pro codes for schools', { skip: !enabled }, () => {
  let admin: User;
  const student = () => prisma.user.create({ data: { email: `s${(seq += 1)}${EMAIL}`, name: `Student ${seq}`, role: Role.STUDENT } });
  const sell = (change: Partial<Parameters<typeof createBatch>[1]> = {}) =>
    createBatch(admin, {
      buyer: 'Test High School',
      count: 3,
      days: 30,
      amount: 15_000,
      bankReference: `CODES${(seq += 1)}X`,
      expiresAt: new Date(Date.now() + 60 * DAY),
      ...change,
    });
  const clear = async () => {
    await prisma.proCodeBatch.deleteMany({ where: { buyer: { startsWith: 'Test ' } } });
    await prisma.user.deleteMany({ where: { email: { endsWith: EMAIL } } });
  };

  before(async () => {
    await clear();
    await prisma.billingSettings.upsert({ where: { id: 'default' }, create: { id: 'default' }, update: { cycleStartsAt: null, graceDays: 3 } });
    admin = await prisma.user.create({ data: { email: `admin${EMAIL}`, name: 'Admin', role: Role.ADMIN } });
  });
  after(async () => {
    await clear();
    await prisma.$disconnect();
  });

  test('a school can use 50 codes, one for each student', async () => {
    const batch = await sell({ count: 50 });
    assert.equal(new Set(batch.codes.map((row) => row.code)).size, 50);
    const students = await Promise.all(batch.codes.map(() => student()));
    for (const [index, user] of students.entries()) await redeemCode(user, batch.codes[index].code);

    assert.equal((await listBatches()).batches.find((row) => row.id === batch.id)?.used, 50);
    for (const user of students) {
      const plan = await getPlan(user.id);
      assert.deepEqual([plan.plan, plan.freeFrom, daysFromNow(plan.proUntil)], ['PRO', 'CODE', 30]);
    }
  });

  test('a code works once, even when two students send it together', async () => {
    const batch = await sell();
    const [first, second] = [await student(), await student()];
    const tries = await Promise.allSettled([redeemCode(first, batch.codes[0].code), redeemCode(second, batch.codes[0].code)]);
    assert.deepEqual(tries.map((row) => row.status).sort(), ['fulfilled', 'rejected']);
    assert.equal(await prisma.proBonus.count({ where: { userId: { in: [first.id, second.id] } } }), 1);
  });

  test('one student cannot use two codes of the same school, but can use another school’s', async () => {
    const [batch, other] = [await sell(), await sell({ buyer: 'Test Lesson Centre' })];
    const user = await student();
    await redeemCode(user, batch.codes[0].code);
    await assert.rejects(redeemCode(user, batch.codes[0].code), /already used this code/);
    await assert.rejects(redeemCode(user, batch.codes[1].code), /Each student gets one/);
    assert.equal((await getBatch(batch.id)).codes.filter((row) => row.usedAt).length, 1, 'the second code is still free');
    await redeemCode(user, other.codes[0].code.toLowerCase());
    assert.equal(daysFromNow((await getPlan(user.id)).proUntil), 60, 'added after the first');
  });

  test('wrong, cancelled and out-of-date codes are refused; used ones keep working after a cancel', async () => {
    const batch = await sell();
    const user = await student();
    await redeemCode(user, batch.codes[0].code);
    await cancelUnused(admin, batch.id);
    assert.equal((await getPlan(user.id)).plan, 'PRO');
    const late = await student();
    await assert.rejects(redeemCode(late, batch.codes[1].code), /cancelled/);
    await assert.rejects(redeemCode(late, 'NOTACODE'), /do not know this code/);
    const old = await sell();
    await prisma.proCodeBatch.update({ where: { id: old.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    await assert.rejects(redeemCode(late, old.codes[0].code), /last day/);
    await assert.rejects(redeemCode(admin, old.codes[0].code), /learner accounts/);
    assert.equal((await getPlan(late.id)).plan, 'FREE');
  });

  test('Pro from a code starts after Pro already paid for', async () => {
    const user = await student();
    await recordOfflinePurchase(admin, { email: user.email, product: PlanProduct.PRO_MONTH, bankReference: `CODES${(seq += 1)}P` });
    await redeemCode(user, (await sell()).codes[0].code);
    assert.equal(daysFromNow((await getPlan(user.id)).proUntil), 60);
  });

  test('one bank transfer is recorded once, for codes or for a learner', async () => {
    const user = await student();
    await sell({ bankReference: 'CODES SAME 1' });
    await assert.rejects(sell({ bankReference: 'codessame1' }), /already recorded for Test High School/);
    await assert.rejects(
      recordOfflinePurchase(admin, { email: user.email, product: PlanProduct.PRO_MONTH, bankReference: 'CODESSAME1' }),
      /already recorded for the Pro codes/,
    );
    await assert.rejects(sell({ bankReference: undefined }), /Enter the bank reference/);
    await sell({ bankReference: undefined, amount: 0 });
  });
});
