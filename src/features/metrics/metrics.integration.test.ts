// Must come first: it points the app at the test database.
import { integrationEnabled as enabled } from '../quiz/integration-test-env';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import type { Request, Response } from 'express';
import { PlanProduct, Prisma, QuizMode, Role } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { deviceOf, withRequestContext } from '../../lib/request-context';
import { assertCanStartQuiz, recordOfflinePurchase } from '../billing/billing.service';
import { getRules, invalidatePlans } from '../billing/plans';
import { ProductEvent, eventAction, messageSent, trackEvent } from './events';
import { metricsFor, periodsFor, retentionCohorts } from './metrics.service';
import { signupFields, sourceLabel } from './signup-source';

/*
 *   QUIZ_TEST_DATABASE_URL=postgresql://.../quiz_test npx tsx --test src/features/metrics/metrics.integration.test.ts
 */

const DAY = 86_400_000;
const HOUR = 3_600_000;
const PHONE = 'Mozilla/5.0 (Linux; Android 13; SM-A145F) AppleWebKit/537.36 Chrome/120.0 Mobile Safari/537.36';

describe('metric rules', () => {
  test('this week so far is compared with the same span of last week, in Lagos time', () => {
    // Wednesday 10 March 2027, 15:00 Lagos.
    const now = new Date('2027-03-10T14:00:00Z');
    const { current, previous } = periodsFor('week', now);
    assert.equal(current.from.toISOString(), '2027-03-07T23:00:00.000Z', 'Monday 00:00 Lagos');
    assert.equal(current.to.toISOString(), now.toISOString());
    assert.equal(previous.from.toISOString(), '2027-02-28T23:00:00.000Z');
    assert.equal(previous.to.toISOString(), '2027-03-03T14:00:00.000Z', 'last Wednesday, same hour');

    // Just after midnight on a Monday in Lagos is still Monday, not Sunday.
    assert.equal(periodsFor('week', new Date('2027-03-07T23:30:00Z')).current.from.toISOString(), '2027-03-07T23:00:00.000Z');

    const month = periodsFor('month', now);
    assert.equal(month.current.from.toISOString(), '2027-02-28T23:00:00.000Z', '1 March 00:00 Lagos');
    assert.equal(month.previous.from.toISOString(), '2027-01-31T23:00:00.000Z');
    assert.equal(month.previous.to.toISOString(), '2027-02-10T14:00:00.000Z', 'the same 9 days and 15 hours into February');
  });

  test('sign-up source: utm_source first, then the referring site, else direct', () => {
    assert.equal(sourceLabel({ utmSource: 'whatsapp_group', referrer: 'google.com' }), 'whatsapp_group');
    assert.equal(sourceLabel({ referrer: 'https://l.facebook.com/l.php?u=x' }), 'facebook');
    assert.equal(sourceLabel({ referrer: 'web.whatsapp.com' }), 'whatsapp');
    assert.equal(sourceLabel({ referrer: 'www.google.com.ng' }), 'google');
    assert.equal(sourceLabel({ referrer: 'myschool.ng' }), 'myschool.ng');
    assert.equal(sourceLabel({ referrer: 'www.dolearnn.com' }), 'direct');
    assert.equal(sourceLabel(undefined), 'direct');
    assert.equal(signupFields('tester@example.com', undefined).isTest, true);
    assert.equal(signupFields('ada@gmail.com', { landingPath: '/jamb?utm_source=x' }).signupLandingPath, '/jamb');
  });

  test('device from the browser', () => {
    assert.equal(deviceOf(PHONE), 'phone');
    assert.equal(deviceOf('Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)'), 'tablet');
    assert.equal(deviceOf('Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0'), 'desktop');
    assert.equal(deviceOf(null), 'unknown');
  });
});

const EMAIL_DOMAIN = '@metrics-itest.local';

// A week nobody else's test data reaches: Monday 8 January 2029, Lagos.
const MONDAY = new Date('2029-01-07T23:00:00Z');
const WEEK = { from: MONDAY, to: new Date(MONDAY.getTime() + 7 * DAY) };
const LATER = new Date(MONDAY.getTime() + 60 * DAY);

/** Waits for fire-and-forget log entries. */
async function logEntries(where: Prisma.AuditLogWhereInput, expected = 1) {
  for (let i = 0; i < 40; i += 1) {
    const rows = await prisma.auditLog.findMany({ where, orderBy: { createdAt: 'asc' } });
    if (rows.length >= expected) return rows;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return prisma.auditLog.findMany({ where });
}

/** Runs fn as if inside a request from this browser. */
function asRequest<T>(userAgent: string, fn: () => Promise<T>) {
  const req = { header: (name: string) => (name.toLowerCase() === 'user-agent' ? userAgent : undefined), ip: '10.0.0.1' } as unknown as Request;
  return new Promise<T>((resolve, reject) => {
    withRequestContext(req, {} as Response, () => {
      fn().then(resolve, reject);
    });
  });
}

describe('metrics integration', { skip: enabled ? false : 'set QUIZ_TEST_DATABASE_URL to a test database to run' }, () => {
  let admin: { id: string; role: Role; email: string };
  let subjectId: string;
  let serial = 0;

  async function makeUser(input: { createdAt: Date; role?: Role; isTest?: boolean; source?: string }) {
    serial += 1;
    const email = `m${serial}-${Date.now()}${EMAIL_DOMAIN}`;
    const user = await prisma.user.create({
      data: {
        email,
        name: `Metrics Learner ${serial}`,
        role: input.role ?? Role.STUDENT,
        isTest: input.isTest ?? false,
        signupSource: input.source ?? 'direct',
        createdAt: input.createdAt,
        learnerProfile: { create: { department: 'SCIENCE' } },
      },
      select: { id: true, role: true },
    });
    return { id: user.id, role: user.role, email };
  }

  async function quiz(userId: string, at: Date, score: number, extra: Partial<Prisma.QuizAttemptUncheckedCreateInput> = {}) {
    return prisma.quizAttempt.create({
      data: {
        userId,
        subjectId,
        mode: QuizMode.PRACTICE,
        status: 'SUBMITTED',
        questionIds: [],
        totalQuestions: 10,
        startedAt: at,
        submittedAt: at,
        scorePercent: score,
        answers: {},
        ...extra,
      },
    });
  }

  async function pay(learner: { email: string }, paidAt: Date, days = 30) {
    const purchase = await recordOfflinePurchase(admin, {
      email: learner.email,
      product: PlanProduct.PRO_MONTH,
      bankReference: `MT${Date.now()}${serial}${Math.round(Math.random() * 1e6)}`,
    });
    return prisma.planPurchase.update({
      where: { id: purchase.id },
      data: { paidAt, startsAt: paidAt, endsAt: new Date(paidAt.getTime() + days * DAY) },
    });
  }

  const cleanUp = async () => {
    await prisma.auditLog.deleteMany({ where: { actor: { email: { endsWith: EMAIL_DOMAIN } } } });
    await prisma.user.deleteMany({ where: { email: { endsWith: EMAIL_DOMAIN } } });
    await prisma.subject.deleteMany({ where: { slug: 'metrics-itest' } });
  };

  before(async () => {
    await cleanUp();
    await prisma.billingSettings.upsert({ where: { id: 'default' }, create: { id: 'default' }, update: { cycleStartsAt: null, graceDays: 3 } });
    invalidatePlans();
    const adminUser = await prisma.user.create({ data: { email: `admin-${Date.now()}${EMAIL_DOMAIN}`, name: 'Metrics Admin', role: 'ADMIN' } });
    admin = { id: adminUser.id, role: Role.ADMIN, email: adminUser.email };
    subjectId = (await prisma.subject.create({ data: { slug: 'metrics-itest', name: 'Metrics Subject' } })).id;
  });

  after(async () => {
    await cleanUp();
    await prisma.$disconnect();
  });

  test('one meaning for every number, with staff, teachers and test accounts left out', async () => {
    const at = (hours: number) => new Date(MONDAY.getTime() + hours * HOUR);

    // Ada: quiz 2 hours after signing up, again on Wednesday, pays on Tuesday.
    const ada = await makeUser({ createdAt: at(10), source: 'whatsapp' });
    await quiz(ada.id, at(12), 40);
    await quiz(ada.id, at(58), 70);
    const adaPurchase = await pay(ada, at(30));
    // Bola: first quiz after 30 hours, so not activated.
    const bola = await makeUser({ createdAt: at(10), source: 'direct' });
    await quiz(bola.id, at(40), 50);
    // Chidi: activated, but both quizzes on the same Lagos day.
    const chidi = await makeUser({ createdAt: at(9), source: 'whatsapp' });
    await quiz(chidi.id, at(10), 60);
    await quiz(chidi.id, at(11), 65, { isReview: true });
    // Never counted: a test account and a teacher, with a quiz and a payment each.
    const tester = await makeUser({ createdAt: at(10), isTest: true });
    await quiz(tester.id, at(11), 90);
    await pay(tester, at(12));
    const teacher = await makeUser({ createdAt: at(10), role: Role.TEACHER });
    await quiz(teacher.id, at(11), 90);

    // Renewals: Dayo's month ended this week and he paid again 3 days later;
    // Efe's ended and she did not.
    const dayo = await makeUser({ createdAt: new Date(MONDAY.getTime() - 40 * DAY) });
    await pay(dayo, new Date(MONDAY.getTime() - 28 * DAY));
    await pay(dayo, at(5 * 24));
    const efe = await makeUser({ createdAt: new Date(MONDAY.getTime() - 40 * DAY) });
    await pay(efe, new Date(MONDAY.getTime() - 29 * DAY));

    // A failed action by a learner counts; one by the test account does not.
    await prisma.auditLog.createMany({
      data: [
        { actorUserId: ada.id, action: 'QUIZ_STARTED', entityType: 'QUIZ_ATTEMPT', entityId: 'x', outcome: 'FAILED', summary: 'Tried', metadata: { error: 'Network' }, createdAt: at(20) },
        { actorUserId: tester.id, action: 'QUIZ_STARTED', entityType: 'QUIZ_ATTEMPT', entityId: 'x', outcome: 'FAILED', summary: 'Tried', createdAt: at(20) },
      ],
    });

    const report = await metricsFor(WEEK, LATER);
    const v = report.values;
    assert.equal(v.newSignups.value, 3, 'Ada, Bola, Chidi');
    assert.deepEqual(
      report.details.signupsBySource.map((row) => [row.source, row.signups]),
      [['whatsapp', 2], ['direct', 1]],
    );
    assert.deepEqual([v.activated.numerator, v.activated.denominator, v.activated.value], [2, 3, 66.7]);
    assert.deepEqual([v.cameBack.numerator, v.cameBack.denominator], [1, 2], 'only Ada practised on a second day');
    assert.deepEqual([v.freeToPro.numerator, v.freeToPro.denominator], [1, 2]);
    assert.equal(v.activeLearners.value, 3, 'test account and teacher left out');
    assert.equal(v.scoreChange.value, 30, 'Ada: 40 then 70');
    assert.equal(v.scoreChange.denominator, 1, 'the review is not a second score for Chidi');
    assert.equal(v.proRevenue.value, adaPurchase.amount + (await prisma.planPurchase.findFirst({ where: { userId: dayo.id, paidAt: at(120) } }))!.amount);
    assert.deepEqual([v.renewal.numerator, v.renewal.denominator, v.renewal.value], [1, 2, 50]);
    assert.equal(v.failedActions.value, 1);
    assert.equal(report.details.failedTop[0].reason, 'Network');
    assert.equal(v.learners.value! >= 5, true);

    // Seen just after the week, Efe's month ended under 7 days ago: she may
    // still renew, so she waits and is not yet counted as not renewing.
    const early = await metricsFor(WEEK, new Date(WEEK.to.getTime() + HOUR));
    assert.equal(early.details.renewalsWaiting, 1);
    assert.deepEqual([early.values.renewal.numerator, early.values.renewal.denominator], [1, 1]);

    // Retention: Ada's group has a week-1 figure once every member has lived week 1.
    await quiz(ada.id, at(24 * 9), 75);
    const cohorts = await retentionCohorts(new Date(MONDAY.getTime() + 30 * DAY));
    const ours = cohorts.find((row) => row.weekStart === MONDAY.toISOString())!;
    assert.equal(ours.size, 3);
    assert.equal(ours.week1, 33.3, 'Ada was active in her second week');
    assert.equal(ours.week8, null, 'week 8 has not happened yet');
  });

  test('events: once per action, with the learner and the device', async () => {
    const learner = await makeUser({ createdAt: new Date() });
    const rules = await getRules();
    for (let i = 0; i < rules.quizzesPerDay; i += 1) {
      await quiz(learner.id, new Date(), 50);
    }
    await asRequest(PHONE, () => assert.rejects(assertCanStartQuiz(learner, { utme: false }), /free quizzes for today/));
    const [hit] = await logEntries({ actorUserId: learner.id, action: eventAction(ProductEvent.FREE_LIMIT_HIT) });
    assert.equal((hit.metadata as Record<string, unknown>).event, 'free_limit_hit');
    assert.equal((hit.metadata as Record<string, unknown>).device, 'phone');
    assert.equal((hit.metadata as Record<string, unknown>).used, rules.quizzesPerDay);

    // A payment: the device comes from the checkout, not from the webhook.
    await asRequest(PHONE, async () =>
      trackEvent({ user: learner, event: ProductEvent.UPGRADE_VIEWED, summary: 'Saw', metadata: { where: 'plan_page' } }),
    );
    await pay(learner, new Date());
    const [paid] = await logEntries({ actorUserId: learner.id, action: eventAction(ProductEvent.PAYMENT_SUCCEEDED) });
    assert.equal((paid.metadata as Record<string, unknown>).gateway, 'OFFLINE');
    assert.equal((paid.metadata as Record<string, unknown>).device, 'unknown', 'recorded by an admin, no learner device');

    messageSent({ user: learner, kind: 'class_reminder', title: 'Physics class at 6 pm', channels: ['in_app'] });
    const [message] = await logEntries({ actorUserId: learner.id, action: eventAction(ProductEvent.MESSAGE_SENT) });
    assert.equal((message.metadata as Record<string, unknown>).kind, 'class_reminder');

    const counts = await prisma.auditLog.groupBy({
      by: ['action'],
      where: { actorUserId: learner.id },
      _count: { _all: true },
    });
    for (const row of counts) assert.equal(row._count._all, 1, `${row.action} written once`);
  });
});
