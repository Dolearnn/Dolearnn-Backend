// Must be first: it points DATABASE_URL at the test database before Prisma loads.
import { integrationEnabled as enabled } from '../quiz/integration-test-env';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { PlanProduct, Prisma, QuizMode, Role } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { findAdminAlerts } from '../alerts/alerts.detect';
import { saveAutoMessage } from '../messages/auto';
import {
  getMyParentReport,
  getPublicReport,
  listParentReports,
  markParentReportSent,
  prepareParentReports,
  reportWeek,
  saveParentContact,
  setReportsFromLink,
} from './parent-report';

const EMAIL_DOMAIN = '@parent-itest.local';
// A week far from the other tests' data: Monday 2 to Sunday 8 August 2032.
const lagos = (day: string, time = '12:00') => new Date(`2032-${day}T${time}:00+01:00`);
const SUNDAY = lagos('08-08', '18:05');

test('reports are due from Sunday 6 pm, and on Monday for the week before', () => {
  const week = (now: Date) => reportWeek(now)?.toISOString() ?? null;
  const monday = lagos('08-02', '00:00').toISOString();
  assert.equal(week(lagos('08-08', '17:59')), null);
  assert.equal(week(lagos('08-08', '18:00')), monday);
  assert.equal(week(lagos('08-09', '23:59')), monday);
  assert.equal(week(lagos('08-10', '00:00')), null);
});

describe('parent reports', { skip: enabled ? false : 'set QUIZ_TEST_DATABASE_URL to a test database to run' }, () => {
  let mathsId: string;
  let algebraId: string;
  let opticsId: string;
  let serial = 0;

  async function makeUser(
    name: string,
    options: { pro?: boolean; isTest?: boolean; profile?: Partial<Prisma.LearnerProfileUncheckedCreateInput> } = {},
  ) {
    serial += 1;
    const user = await prisma.user.create({
      data: {
        email: `p${serial}-${Date.now()}${EMAIL_DOMAIN}`,
        name,
        role: Role.STUDENT,
        isTest: options.isTest ?? false,
        learnerProfile: { create: { parentWhatsapp: '+2347061234567', ...options.profile } as Prisma.LearnerProfileUncheckedCreateWithoutUserInput },
      },
      select: { id: true, role: true, email: true },
    });
    if (options.pro !== false) {
      await prisma.planPurchase.create({
        data: {
          userId: user.id,
          product: PlanProduct.PRO_MONTH,
          amount: 7000,
          reference: `parent-${user.id}`,
          status: 'PAID',
          gateway: 'OFFLINE',
          paidAt: lagos('08-01'),
          startsAt: lagos('08-01'),
          endsAt: lagos('08-31'),
        },
      });
    }
    return user;
  }

  const quiz = (userId: string, at: Date, correct: number, topicId = algebraId, extra: Partial<Prisma.QuizAttemptUncheckedCreateInput> = {}) =>
    prisma.quizAttempt.create({
      data: {
        userId,
        subjectId: mathsId,
        mode: QuizMode.PRACTICE,
        status: 'SUBMITTED',
        questionIds: [],
        totalQuestions: 10,
        correctCount: correct,
        startedAt: at,
        submittedAt: at,
        scorePercent: correct * 10,
        answers: {},
        topicBreakdown: [{ topicId, name: topicId === algebraId ? 'Algebra' : 'Optics', attempted: 10, correct }],
        ...extra,
      },
    });

  const reportOf = (userId: string) => prisma.messageSend.findFirstOrThrow({ where: { userId, kind: 'parent_report' } });

  const cleanUp = async () => {
    await prisma.user.deleteMany({ where: { email: { endsWith: EMAIL_DOMAIN } } });
    await prisma.subject.deleteMany({ where: { slug: 'parent-itest' } });
    await prisma.autoMessage.deleteMany({ where: { kind: 'parent_report' } });
  };

  before(async () => {
    await cleanUp();
    const subject = await prisma.subject.create({ data: { slug: 'parent-itest', name: 'Parent Mathematics', isActive: true } });
    mathsId = subject.id;
    algebraId = (await prisma.topic.create({ data: { subjectId: mathsId, slug: 'algebra', name: 'Algebra' } })).id;
    opticsId = (await prisma.topic.create({ data: { subjectId: mathsId, slug: 'optics', name: 'Optics' } })).id;
  });

  after(async () => {
    await cleanUp();
    await prisma.$disconnect();
  });

  test('one report each on Sunday, with the week’s real numbers and a link that works', async () => {
    const ada = await makeUser('Ada Obi', { profile: { guardianName: 'Mrs Obi' } });
    await quiz(ada.id, lagos('07-28'), 3);
    await quiz(ada.id, lagos('08-03'), 6);
    await quiz(ada.id, lagos('08-05'), 8);
    // Reviews count as practice, not in the score.
    await quiz(ada.id, lagos('08-05', '15:00'), 0, opticsId, { isReview: true });
    await prisma.userTopicStat.create({
      data: { userId: ada.id, learnerId: ada.id, topicId: opticsId, attempted: 20, correct: 5, lastAttemptAt: lagos('08-05') },
    });

    assert.equal((await prepareParentReports(lagos('08-08', '17:00'))).prepared, 0);
    assert.equal((await prepareParentReports(SUNDAY)).prepared, 1);
    assert.equal((await prepareParentReports(lagos('08-09', '09:00'))).prepared, 0, 'never twice');

    const row = await reportOf(ada.id);
    for (const line of [
      'Hello Mrs Obi,',
      "*Ada's week on DoLearnn*",
      '2 Aug to 8 Aug',
      '• Practised on 2 days, 30 questions',
      '• Score: 70% (last week 30%)',
      '• Most improved: Algebra, from 30% to 80%',
      '• Next focus: Optics',
      `/report/${row.id}`,
    ]) assert.ok(row.body.includes(line), `${line} in:\n${row.body}`);

    const page = await getPublicReport(row.id, SUNDAY);
    assert.equal(page.firstName, 'Ada');
    assert.deepEqual(page.days, [false, true, false, true, false, false, false]);
    assert.equal(page.scorePercent, 70);
    assert.equal(page.reportsOn, true);
    assert.equal(JSON.stringify(page).includes('Obi'), false, 'first name only');
    // Practice after that week does not change that week's page.
    await quiz(ada.id, lagos('08-11'), 1);
    assert.equal((await getPublicReport(row.id, lagos('08-12'))).improved?.to, 80);

    await assert.rejects(getPublicReport(row.id, lagos('11-30')), /no longer available/);
    await assert.rejects(getPublicReport('00000000-0000-4000-8000-000000000000', SUNDAY), /no longer available/);
  });

  test('not for Free, test accounts, no number, or stopped', async () => {
    const skipped = [
      await makeUser('Free Learner', { pro: false }),
      await makeUser('Test Learner', { isTest: true }),
      await makeUser('No Number', { profile: { parentWhatsapp: null } }),
      await makeUser('Stopped Learner', { profile: { parentReportsOffAt: lagos('08-01') } }),
    ];
    await prepareParentReports(SUNDAY);
    assert.equal(await prisma.messageSend.count({ where: { kind: 'parent_report', userId: { in: skipped.map((user) => user.id) } } }), 0);
    const { next } = await listParentReports(SUNDAY);
    assert.equal(next.noNumber, 1);
    assert.equal(next.stopped, 1);
  });

  test('switched off: nothing is written, and the words cannot be edited', async () => {
    const admin = await makeUser('Admin Person', { pro: false });
    const bola = await makeUser('Bola Ade');
    await saveAutoMessage(admin.id, 'parent_report', { enabled: false });
    assert.equal((await prepareParentReports(SUNDAY)).prepared, 0);
    await saveAutoMessage(admin.id, 'parent_report', { enabled: true });
    await assert.rejects(saveAutoMessage(admin.id, 'parent_report', { wording: { title: 'a', body: 'b', cta: 'c' } }), /cannot be changed/);
    assert.equal((await prepareParentReports(SUNDAY)).prepared, 1);
    assert.ok((await reportOf(bola.id)).body.includes('No practice this week'));
  });

  test('the admin is told, sends it once, and a stop from the link takes it off the list', async () => {
    const chi = await makeUser('Chi Eze');
    const dan = await makeUser('Dan Musa');
    await prepareParentReports(SUNDAY);
    const waiting = async () => (await findAdminAlerts(SUNDAY)).find((alert) => alert.kind === 'PARENT_REPORTS')?.title;
    const before = Number.parseInt((await waiting())!, 10);

    const listed = (await listParentReports(SUNDAY)).reports.find((row) => row.name === 'Chi Eze')!;
    assert.match(listed.whatsappUrl!, /^https:\/\/wa\.me\/2347061234567\?text=Hello/);
    await markParentReportSent(listed.id, SUNDAY);
    await markParentReportSent(listed.id, lagos('08-09'));
    assert.deepEqual((await reportOf(chi.id)).whatsappAt, SUNDAY, 'the first time is kept');

    const dansId = (await reportOf(dan.id)).id;
    assert.deepEqual(await setReportsFromLink(dansId, false, SUNDAY), { reportsOn: false });
    const stopped = (await listParentReports(SUNDAY)).reports.find((row) => row.id === dansId)!;
    assert.equal(stopped.stopped, true);
    assert.equal(stopped.whatsappUrl, null);
    assert.equal(Number.parseInt((await waiting())!, 10), before - 2);
    await setReportsFromLink(dansId, true, SUNDAY);
    assert.equal((await getPublicReport(dansId, SUNDAY)).reportsOn, true);
  });

  test('a Pro student sends their own week with one link, and looks after the number', async () => {
    const efe = await makeUser('Efe Oke', { profile: { parentWhatsapp: null } });
    const [first, again] = await Promise.all([getMyParentReport(efe, SUNDAY), getMyParentReport(efe, SUNDAY)]);
    assert.ok(first.isPro && again.isPro);
    assert.equal(first.link, again.link);
    assert.match(first.whatsappUrl, /^https:\/\/wa\.me\/\?text=/);
    assert.equal((await getPublicReport(first.link.split('/').pop()!, SUNDAY)).reportsOn, null, 'nothing to stop yet');

    await assert.rejects(saveParentContact(efe.id, { whatsapp: '123', on: true }), /WhatsApp number/);
    assert.deepEqual(await saveParentContact(efe.id, { whatsapp: '0803 123 4567', on: true }), { whatsapp: '+2348031234567', on: true });
    assert.deepEqual(await saveParentContact(efe.id, { on: false }), { whatsapp: '+2348031234567', on: false });

    const free = await makeUser('Free Again', { pro: false });
    assert.deepEqual(await getMyParentReport(free, SUNDAY), { isPro: false });
  });
});
