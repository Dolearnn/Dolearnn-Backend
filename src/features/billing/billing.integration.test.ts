// Must come first: it points the app at the test database.
import { integrationEnabled as enabled } from '../quiz/integration-test-env';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { PlanProduct } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import {
  getPlan,
  listPlanPurchases,
  normaliseBankReference,
  recordOfflinePurchase,
  refundPurchase,
  subscriptionOf,
} from './billing.service';
import { checkoutDetailsSchema, detailsProblem, getCheckoutDetails, normalisePhone, saveCheckoutDetails } from './checkout-details';
import { invalidatePlans, listProducts } from './plans';

/*
 * Phase 1 payment rules. The database tests run only against a test database:
 *
 *   QUIZ_TEST_DATABASE_URL=postgresql://.../quiz_test npx tsx --test src/features/billing/billing.integration.test.ts
 */

const DAY = 24 * 60 * 60 * 1000;
const at = (days: number, now: Date) => new Date(now.getTime() + days * DAY);

describe('subscription status', () => {
  const now = new Date('2027-02-10T12:00:00Z');
  const paid = (start: number, end: number, extra: Partial<{ refundedAt: Date | null; product: PlanProduct }> = {}) => ({
    product: extra.product ?? PlanProduct.PRO_MONTH,
    startsAt: at(start, now),
    endsAt: at(end, now),
    paidAt: at(start, now),
    refundedAt: extra.refundedAt ?? null,
  });

  test('no payments: free, with no history', () => {
    assert.deepEqual(subscriptionOf([], 3, now), { plan: 'FREE', status: 'NONE', product: null, proUntil: null, graceUntil: null });
  });

  test('active, and a plan queued after it extends the end date', () => {
    const view = subscriptionOf([paid(-10, 20), paid(20, 110, { product: PlanProduct.PRO_3M })], 3, now);
    assert.equal(view.status, 'ACTIVE');
    assert.equal(view.plan, 'PRO');
    assert.equal(view.product, PlanProduct.PRO_MONTH);
    assert.equal(view.proUntil?.getTime(), at(110, now).getTime());
  });

  test('Active, then Grace for 3 days, then Expired', () => {
    assert.equal(subscriptionOf([paid(-30, 0.01)], 3, now).status, 'ACTIVE');
    const grace = subscriptionOf([paid(-31, -1)], 3, now);
    assert.equal(grace.status, 'GRACE');
    assert.equal(grace.plan, 'PRO', 'still Pro during grace');
    assert.equal(grace.graceUntil?.getTime(), at(2, now).getTime());
    assert.equal(subscriptionOf([paid(-33, -2.99)], 3, now).status, 'GRACE');
    const expired = subscriptionOf([paid(-34, -3.01)], 3, now);
    assert.equal(expired.status, 'EXPIRED');
    assert.equal(expired.plan, 'FREE');
  });

  test('a refunded payment gives no Pro time', () => {
    const view = subscriptionOf([paid(-5, 25, { refundedAt: at(-1, now) })], 3, now);
    assert.equal(view.plan, 'FREE');
    assert.equal(view.status, 'CANCELLED');
  });

  test('bank references match whatever the spacing or case', () => {
    assert.equal(normaliseBankReference(' fbn 0012 ab '), 'FBN0012AB');
  });
});

describe('details before paying', () => {
  test('Nigerian numbers are stored one way, however they are typed', () => {
    for (const typed of ['0803 123 4567', '8031234567', '+234 803 123 4567', '2348031234567', '+234 (0)803-123-4567']) {
      assert.equal(normalisePhone(typed), '+2348031234567', typed);
    }
    assert.equal(normalisePhone('+44 7911 123456'), '+447911123456');
    for (const bad of ['12345', '0803 123 456', '0503 123 4567', 'call me']) assert.equal(normalisePhone(bad), null, bad);
  });

  const base = { department: 'SCIENCE', whatsapp: '08031234567', under18: false };
  const messages = (input: object) => {
    const result = checkoutDetailsSchema.safeParse(input);
    return result.success ? [] : result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`);
  };

  test('department and WhatsApp number are required', () => {
    assert.deepEqual(messages(base), []);
    assert.match(messages({ ...base, department: undefined })[0], /department/);
    assert.match(messages({ ...base, whatsapp: '0803' })[0], /whatsapp: Enter a WhatsApp number/);
  });

  test('under 18 needs a guardian name, number and consent', () => {
    assert.equal(messages({ ...base, under18: true }).length, 3);
    assert.deepEqual(
      messages({ ...base, under18: true, guardianName: 'Mrs Ade', parentWhatsapp: '07061234567', guardianConsent: true }),
      [],
    );
  });

  test('checkout is refused until the details are in', () => {
    assert.match(detailsProblem(null)!, /department/);
    assert.match(detailsProblem({ department: 'ARTS', whatsapp: null, under18: null, guardianConsentAt: null })!, /WhatsApp/);
    assert.match(detailsProblem({ department: 'ARTS', whatsapp: '+2348031234567', under18: true, guardianConsentAt: null })!, /guardian/);
    assert.equal(detailsProblem({ department: 'ARTS', whatsapp: '+2348031234567', under18: false, guardianConsentAt: null }), null);
  });
});

const EMAIL_DOMAIN = '@billing-itest.local';

describe('billing integration', { skip: enabled ? false : 'set QUIZ_TEST_DATABASE_URL to a test database to run' }, () => {
  let serial = 0;
  let admin: { id: string; role: 'ADMIN'; email: string };

  async function makeLearner() {
    serial += 1;
    const email = `l${serial}-${Date.now()}${EMAIL_DOMAIN}`;
    const user = await prisma.user.create({ data: { email, name: `Learner ${serial}`, role: 'STUDENT' }, select: { id: true } });
    return { id: user.id, email };
  }

  const cleanUp = () => prisma.user.deleteMany({ where: { email: { endsWith: EMAIL_DOMAIN } } });

  before(async () => {
    await cleanUp();
    await prisma.billingSettings.upsert({ where: { id: 'default' }, create: { id: 'default' }, update: { cycleStartsAt: null, graceDays: 3 } });
    invalidatePlans();
    const email = `admin-${Date.now()}${EMAIL_DOMAIN}`;
    const created = await prisma.user.create({ data: { email, name: 'Test Admin', role: 'ADMIN' }, select: { id: true } });
    admin = { id: created.id, role: 'ADMIN', email };
  });

  after(async () => {
    await cleanUp();
    await prisma.$disconnect();
  });

  test('the plans on sale are Pro for 30 and 90 days; the old pass is not sold', async () => {
    const products = await listProducts();
    assert.deepEqual(
      products.map((offer) => [offer.product, offer.price, offer.days]),
      [['PRO_MONTH', 7000, 30], ['PRO_3M', 20000, 90]],
    );
  });

  test('details are saved without any payment, and the learner shows up to follow up', async () => {
    const learner = await makeLearner();
    assert.equal((await getCheckoutDetails(learner.id)).complete, false);

    const saved = await saveCheckoutDetails(
      learner.id,
      checkoutDetailsSchema.parse({
        department: 'COMMERCIAL',
        stage: 'SS3',
        examYear: 2027,
        state: 'Lagos',
        whatsapp: '0803 123 4567',
        under18: true,
        guardianName: 'Mrs Ade',
        parentWhatsapp: '07061234567',
        guardianConsent: true,
        plan: 'PRO_3M',
      }),
    );
    assert.equal(saved.complete, true);
    assert.equal(saved.whatsapp, '+2348031234567');
    assert.equal(saved.parentWhatsapp, '+2347061234567');
    assert.ok(saved.guardianConsentAt);

    const report = await listPlanPurchases({ take: 5 });
    const lead = report.leads.find((row) => row.email === learner.email);
    assert.ok(lead, 'an abandoned checkout is listed');
    assert.equal(lead.department, 'COMMERCIAL');
    assert.equal(lead.checkoutPlan, 'PRO_3M');

    // Once they are on Pro they leave the follow-up list.
    await recordOfflinePurchase(admin, { email: learner.email, product: PlanProduct.PRO_MONTH, bankReference: `L${Date.now()}` });
    const after = await listPlanPurchases({ take: 5 });
    assert.equal(after.leads.some((row) => row.email === learner.email), false);
  });

  test('a manual payment needs a bank reference, and the same one is refused twice', async () => {
    const learner = await makeLearner();
    const other = await makeLearner();
    const reference = `GTB ${Date.now()}`;

    const first = await recordOfflinePurchase(admin, { email: learner.email, product: PlanProduct.PRO_MONTH, bankReference: reference });
    assert.equal(first.status, 'PAID');
    assert.equal(first.recordedById, admin.id);
    assert.equal(first.amount, 7000);
    const days = (first.endsAt!.getTime() - first.startsAt!.getTime()) / DAY;
    assert.equal(days, 30);

    await assert.rejects(
      // Same reference, typed differently, for another learner.
      recordOfflinePurchase(admin, { email: other.email, product: PlanProduct.PRO_3M, bankReference: reference.toLowerCase().replace(' ', '  ') }),
      (error: { statusCode?: number; code?: string; message: string }) =>
        error.statusCode === 409 && error.code === 'DUPLICATE_REFERENCE' && /Learner \d+/.test(error.message),
    );
    assert.equal(await prisma.planPurchase.count({ where: { userId: other.id } }), 0);
    await assert.rejects(recordOfflinePurchase(admin, { email: other.email, product: PlanProduct.PRO_MONTH, bankReference: ' ab ' }), /bank reference/);
  });

  test('monthly then 3-month: the 90 days start when the current period ends', async () => {
    const learner = await makeLearner();
    const month = await recordOfflinePurchase(admin, { email: learner.email, product: PlanProduct.PRO_MONTH, bankReference: `A${Date.now()}` });
    const quarter = await recordOfflinePurchase(admin, { email: learner.email, product: PlanProduct.PRO_3M, bankReference: `B${Date.now()}` });
    assert.equal(quarter.startsAt!.getTime(), month.endsAt!.getTime());
    assert.equal((quarter.endsAt!.getTime() - quarter.startsAt!.getTime()) / DAY, 90);
    const plan = await getPlan(learner.id);
    assert.equal(plan.status, 'ACTIVE');
    assert.equal(plan.proUntil!.getTime(), quarter.endsAt!.getTime());
  });

  test('paid before the first cycle: Pro is on now and the days count from the cycle start', async () => {
    const cycle = new Date(Date.now() + 10 * DAY);
    await prisma.billingSettings.update({ where: { id: 'default' }, data: { cycleStartsAt: cycle } });
    invalidatePlans();
    try {
      const learner = await makeLearner();
      const purchase = await recordOfflinePurchase(admin, { email: learner.email, product: PlanProduct.PRO_MONTH, bankReference: `C${Date.now()}` });
      assert.equal((await getPlan(learner.id)).plan, 'PRO');
      assert.equal(purchase.endsAt!.getTime(), cycle.getTime() + 30 * DAY);
    } finally {
      await prisma.billingSettings.update({ where: { id: 'default' }, data: { cycleStartsAt: null } });
      invalidatePlans();
    }
  });

  test('a refund adds a reversal entry, ends Pro and cannot be done twice', async () => {
    const learner = await makeLearner();
    const purchase = await recordOfflinePurchase(admin, { email: learner.email, product: PlanProduct.PRO_MONTH, bankReference: `D${Date.now()}` });
    assert.equal((await getPlan(learner.id)).plan, 'PRO');

    await refundPurchase(admin, purchase.id, { reason: 'Paid twice by mistake' });
    const rows = await prisma.planPurchase.findMany({ where: { userId: learner.id }, orderBy: { createdAt: 'asc' } });
    assert.equal(rows.length, 2, 'the payment is kept and a reversal is added');
    assert.ok(rows[0].refundedAt);
    assert.equal(rows[1].status, 'REVERSAL');
    assert.equal(rows[1].amount, -7000);
    assert.equal(rows[1].reversalOfId, purchase.id);
    assert.equal(rows[1].recordedById, admin.id);

    const plan = await getPlan(learner.id);
    assert.equal(plan.plan, 'FREE');
    assert.equal(plan.status, 'CANCELLED');
    await assert.rejects(refundPurchase(admin, purchase.id, { reason: 'again' }), /already been refunded/);

    const report = await listPlanPurchases({ take: 200 });
    const mine = report.purchases.filter((row) => row.learner.email === learner.email);
    assert.deepEqual(mine.map((row) => row.amount).sort((a, b) => a - b), [-7000, 7000]);
    assert.equal(mine.find((row) => row.amount > 0)!.recordedBy, 'Test Admin');
  });
});
