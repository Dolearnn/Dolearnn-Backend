// Must be first: it points DATABASE_URL at the test database before Prisma loads.
import { integrationEnabled as enabled } from '../quiz/integration-test-env';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { PlanProduct, Prisma, QuizMode, Role } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { getMyWeek, saveGoal, saveSelfCheck, selfCheckWeek, teacherSelfChecks } from './week.service';

const EMAIL_DOMAIN = '@week-itest.local';
// A week far from the other tests' classes: Monday 3 to Sunday 9 March 2031.
const lagos = (day: string, time = '12:00') => new Date(`2031-${day}T${time}:00+01:00`);
const SUNDAY = lagos('03-09', '18:00');

test('the self-check opens on Sunday, and on Monday for the week before', () => {
  const week = (now: Date) => selfCheckWeek(now)?.toISOString() ?? null;
  const monday3 = lagos('03-03', '00:00').toISOString();
  assert.equal(week(lagos('03-08', '23:59')), null);
  assert.equal(week(lagos('03-09', '00:00')), monday3);
  assert.equal(week(lagos('03-10', '23:59')), monday3);
  assert.equal(week(lagos('03-11', '00:00')), null);
});

describe('my week', { skip: enabled ? false : 'set QUIZ_TEST_DATABASE_URL to a test database to run' }, () => {
  let mathsId: string;
  let physicsId: string;
  let algebraId: string;
  let teacher: { userId: string; id: string };
  let serial = 0;

  async function makeUser(role: Role = Role.STUDENT) {
    serial += 1;
    return prisma.user.create({
      data: { email: `k${serial}-${Date.now()}${EMAIL_DOMAIN}`, name: `Week Learner ${serial}`, role },
      select: { id: true, role: true, email: true },
    });
  }

  const quiz = (userId: string, at: Date, score: number, extra: Partial<Prisma.QuizAttemptUncheckedCreateInput> = {}) =>
    prisma.quizAttempt.create({
      data: {
        userId,
        subjectId: mathsId,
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

  const goPro = (userId: string) =>
    prisma.planPurchase.create({
      data: {
        userId,
        product: PlanProduct.PRO_MONTH,
        amount: 7000,
        reference: `week-${userId}`,
        status: 'PAID',
        gateway: 'OFFLINE',
        paidAt: lagos('03-01'),
        startsAt: lagos('03-01'),
        endsAt: lagos('03-31'),
      },
    });

  const cleanUp = async () => {
    await prisma.liveClass.deleteMany({ where: { subjectName: 'Week Mathematics' } });
    await prisma.user.deleteMany({ where: { email: { endsWith: EMAIL_DOMAIN } } });
    await prisma.question.deleteMany({ where: { subject: { slug: { startsWith: 'week-itest' } } } });
    await prisma.subject.deleteMany({ where: { slug: { startsWith: 'week-itest' } } });
  };

  before(async () => {
    await cleanUp();
    mathsId = (await prisma.subject.create({ data: { slug: 'week-itest-maths', name: 'Week Maths' } })).id;
    physicsId = (await prisma.subject.create({ data: { slug: 'week-itest-physics', name: 'Week Physics' } })).id;
    algebraId = (await prisma.topic.create({ data: { subjectId: mathsId, slug: 'week-algebra', name: 'Algebra' } })).id;
    const account = await makeUser(Role.TEACHER);
    const profile = await prisma.teacherProfile.create({ data: { userId: account.id, firstName: 'Week', lastName: 'Teacher' } });
    teacher = { userId: account.id, id: profile.id };
    // Learners with no scores are placed in Maths.
    await prisma.liveClass.createMany({
      data: [
        { kind: 'MATHS', subjectName: 'Week Mathematics', startsAt: lagos('03-03', '18:00'), teacherId: teacher.id, published: true },
        { kind: 'MATHS', subjectName: 'Week Mathematics', startsAt: lagos('03-05', '18:00'), teacherId: teacher.id, published: true, cancelledAt: lagos('03-04') },
      ],
    });
  });

  after(async () => {
    await cleanUp();
    await prisma.$disconnect();
  });

  test('a goal is saved, replaced, and measured against this week only', async () => {
    const ada = await makeUser();
    assert.equal((await getMyWeek(ada, SUNDAY)).goal, null);
    await saveGoal(ada, { practiceDays: 5, classes: 2, retakes: 1 });
    await saveGoal(ada, { practiceDays: 4, classes: 0, retakes: 1 });

    await quiz(ada.id, lagos('03-02', '23:30'), 50); // last Sunday
    await quiz(ada.id, lagos('03-03', '00:10'), 60); // Monday in Lagos, still Sunday in UTC
    await quiz(ada.id, lagos('03-03', '20:00'), 70);
    await quiz(ada.id, lagos('03-06'), 80);

    const week = await getMyWeek(ada, SUNDAY);
    assert.deepEqual(week.goal, { practiceDays: 4, classes: 0, retakes: 1 });
    assert.deepEqual(week.progress.days, [true, false, false, true, false, false, false]);
    assert.equal(week.progress.practiceDays, 2);
    assert.equal(week.weekStart, '2031-03-03');
    assert.equal(week.today, 6);
  });

  test('scores per subject compare ordinary quizzes, this week and last', async () => {
    const ben = await makeUser();
    await quiz(ben.id, lagos('02-25'), 40);
    await quiz(ben.id, lagos('02-26'), 50);
    await quiz(ben.id, lagos('03-04'), 60);
    await quiz(ben.id, lagos('03-04'), 5, { isReview: true });
    await quiz(ben.id, lagos('03-04'), 5, { isUtme: true, subjectIds: [mathsId, physicsId] });
    await quiz(ben.id, lagos('03-05'), 70, { subjectId: physicsId });
    await quiz(ben.id, lagos('02-20'), 99); // two weeks ago

    const { subjects } = await getMyWeek(ben, SUNDAY);
    assert.deepEqual(subjects, [
      { name: 'Week Maths', now: 60, nowQuizzes: 1, before: 45, beforeQuizzes: 2, change: 15 },
      { name: 'Week Physics', now: 70, nowQuizzes: 1, before: null, beforeQuizzes: 0, change: null },
    ]);
  });

  test('the latest retake shows the score before and after on the same topics', async () => {
    const chi = await makeUser();
    const options = [{ id: 'A', text: 'Yes' }, { id: 'B', text: 'No' }];
    const ids = ['1', '2', '3', '4'].map((n) => `week-itest-q${n}`);
    await prisma.question.createMany({
      data: ids.map((id) => ({ id, subjectId: mathsId, topicId: algebraId, text: id, options, correctOptionId: 'A', status: 'PUBLISHED' as const })),
    });
    const first = await quiz(chi.id, lagos('03-04'), 25, {
      topicBreakdown: [{ topicId: algebraId, name: 'Algebra', attempted: 4, correct: 1 }],
    });
    await quiz(chi.id, lagos('03-05'), 75, {
      retakeOfAttemptId: first.id,
      questionIds: ids,
      totalQuestions: 4,
      answers: { [ids[0]]: 'A', [ids[1]]: 'A', [ids[2]]: 'A', [ids[3]]: 'B' },
      topicBreakdown: [{ topicId: algebraId, name: 'Algebra', attempted: 4, correct: 3 }],
    });

    const week = await getMyWeek(chi, SUNDAY);
    assert.equal(week.progress.retakes, 1);
    assert.deepEqual(week.retake?.topics, [{ name: 'Algebra', before: 25, after: 75 }]);
    assert.equal(week.retake?.change, 50);
    assert.deepEqual(week.selfCheck?.suggestions, ['Algebra']);
  });

  test('a Pro student’s self-check reaches the class teacher once, low confidence first', async () => {
    const [low, sure] = [await makeUser(), await makeUser()];
    for (const user of [low, sure]) await goPro(user.id);

    const open = (await getMyWeek(low, SUNDAY)).selfCheck;
    assert.equal(open?.askAttendance, true, 'the cancelled class is ignored, the other one counts');
    assert.equal(open?.teacherReads, true);
    await assert.rejects(saveSelfCheck(low, { confidence: 1, hardest: 'Logarithms' }, SUNDAY), /joined your live classes/);
    await assert.rejects(saveSelfCheck(low, { confidence: 1, hardest: 'Logarithms', attended: 'NONE' }, lagos('03-06')), /opens on Sunday/);

    assert.equal((await saveSelfCheck(sure, { confidence: 4, hardest: 'Sets', attended: 'ALL' }, SUNDAY)).sentToTeacher, true);
    await saveSelfCheck(low, { confidence: 1, hardest: 'Logarithms', attended: 'NONE' }, SUNDAY);
    await assert.rejects(saveSelfCheck(low, { confidence: 3, hardest: 'Sets', attended: 'ALL' }, SUNDAY), /already done/);
    assert.equal((await getMyWeek(low, SUNDAY)).selfCheck?.answers?.hardest, 'Logarithms');

    const { weeks } = await teacherSelfChecks(teacher.userId, SUNDAY);
    assert.deepEqual(weeks[0].checks.map((row) => [row.hardest, row.low, row.attended]), [
      ['Logarithms', true, 'NONE'],
      ['Sets', false, 'ALL'],
    ]);
  });

  test('a Free student’s answers stay with them, and no class question is asked', async () => {
    const dan = await makeUser();
    assert.equal((await getMyWeek(dan, SUNDAY)).selfCheck?.askAttendance, false);
    assert.equal((await saveSelfCheck(dan, { confidence: 2, hardest: 'Optics', attended: 'ALL' }, SUNDAY)).sentToTeacher, false);
    assert.equal((await prisma.selfCheck.findFirstOrThrow({ where: { userId: dan.id } })).attended, null);
    const { weeks } = await teacherSelfChecks(teacher.userId, SUNDAY);
    assert.equal(weeks.flatMap((week) => week.checks).some((row) => row.hardest === 'Optics'), false);
  });
});
