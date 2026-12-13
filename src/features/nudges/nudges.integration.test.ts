// Must be first: it points DATABASE_URL at the test database before Prisma loads.
import { integrationEnabled as enabled } from '../quiz/integration-test-env';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { Prisma, QuizMode, Role } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { isQuietHour, sendNudge } from './nudges';
import { runStudentMessages, sendFlowNudges } from './student-flow';

const EMAIL_DOMAIN = '@nudge-itest.local';
// Far from the other tests: Monday 2 June 2031.
const lagos = (day: number, time = '17:05') => new Date(`2031-06-${String(day).padStart(2, '0')}T${time}:00+01:00`);

test('quiet from 9 pm to 7 am, Nigerian time', () => {
  assert.deepEqual(
    ['06:59', '07:00', '20:59', '21:00', '00:00'].map((time) => isQuietHour(lagos(2, time))),
    [true, false, false, true, true],
  );
});

describe('student messages', { skip: enabled ? false : 'set QUIZ_TEST_DATABASE_URL to a test database to run' }, () => {
  let subjectId: string;
  let serial = 0;

  async function signUp(createdAt: Date) {
    serial += 1;
    return prisma.user.create({
      data: { email: `n${serial}-${Date.now()}${EMAIL_DOMAIN}`, name: `Nudge Learner ${serial}`, role: Role.STUDENT, createdAt },
      select: { id: true, role: true, email: true, name: true, emailRemindersOff: true },
    });
  }

  const quiz = (userId: string, at: Date, extra: Partial<Prisma.QuizAttemptUncheckedCreateInput> = {}) =>
    prisma.quizAttempt.create({
      data: {
        userId,
        subjectId,
        mode: QuizMode.PRACTICE,
        status: 'SUBMITTED',
        questionIds: [],
        totalQuestions: 10,
        startedAt: at,
        submittedAt: at,
        scorePercent: 40,
        answers: {},
        topicBreakdown: [
          { name: 'Algebra', attempted: 5, correct: 1 },
          { name: 'Ratio', attempted: 5, correct: 2 },
          { name: 'Sets', attempted: 5, correct: 5 },
        ],
        ...extra,
      },
    });

  /** What the flow would send this learner right now. */
  const plannedFor = async (userId: string, now: Date) =>
    (await sendFlowNudges({ now, dryRun: true })).planned.filter((row) => row.userId === userId).map((row) => row.kind);

  const cleanUp = async () => {
    await prisma.user.deleteMany({ where: { email: { endsWith: EMAIL_DOMAIN } } });
    await prisma.subject.deleteMany({ where: { slug: { startsWith: 'nudge-itest' } } });
  };

  before(async () => {
    await cleanUp();
    subjectId = (await prisma.subject.create({ data: { name: 'Nudge Itest', slug: 'nudge-itest' } })).id;
  });
  after(async () => {
    await cleanUp();
    await prisma.$disconnect();
  });

  test('one nudge a day, even when several are sent at the same moment, and none at night', async () => {
    const learner = await signUp(lagos(2, '08:00'));
    const nudge = (kind: string) => ({ kind, title: `Nudge ${kind}`, body: 'x', cta: 'Go', path: '/student' });

    assert.equal((await sendNudge(learner, nudge('a'), lagos(3, '21:00'))).sent, false);
    const results = await Promise.all(['a', 'b', 'c', 'd'].map((kind) => sendNudge(learner, nudge(kind), lagos(3, '10:00'))));
    assert.equal(results.filter((result) => result.sent).length, 1);
    assert.equal((await sendNudge(learner, nudge('e'), lagos(3, '20:00'))).sent, false);
    assert.equal((await sendNudge(learner, nudge('f'), lagos(4, '07:00'))).sent, true);
    assert.equal(await prisma.notification.count({ where: { userId: learner.id } }), 2);
  });

  test('day 0: the check is waiting after an hour; after the quiz, the weakest topics', async () => {
    const waiting = await signUp(lagos(5, '09:00'));
    assert.deepEqual(await plannedFor(waiting.id, lagos(5, '09:30')), []);
    assert.deepEqual(await plannedFor(waiting.id, lagos(5, '10:05')), ['first_check']);

    const quick = await signUp(lagos(5, '09:00'));
    await quiz(quick.id, lagos(5, '09:10'));
    assert.deepEqual(await plannedFor(quick.id, lagos(5, '10:05')), ['weak_topics']);
    await sendFlowNudges({ now: lagos(5, '10:05') });
    const note = await prisma.notification.findFirstOrThrow({ where: { userId: quick.id } });
    assert.equal(note.title, 'Your 2 weakest topics are ready');
    assert.equal(note.body, 'From your first quiz: Algebra, Ratio.');
    // Neither pushes tomorrow's mission back.
    assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: quick.id } })).lastReminderAt, null);
  });

  test('day 3: prove it, unless they already retook', async () => {
    const learner = await signUp(lagos(8, '09:00'));
    const first = await quiz(learner.id, lagos(8, '09:10'));
    assert.deepEqual(await plannedFor(learner.id, lagos(10)), []);
    assert.deepEqual(await plannedFor(learner.id, lagos(11, '16:00')), [], 'only in the evening');
    const { planned } = await sendFlowNudges({ now: lagos(11), dryRun: true });
    const mine = planned.find((row) => row.userId === learner.id);
    assert.equal(mine?.title, 'Prove it: retake Algebra');
    assert.equal(mine?.path, `/student/practice?mission=retake:${first.id}`);

    await quiz(learner.id, lagos(11, '12:00'), { retakeOfAttemptId: first.id });
    assert.deepEqual(await plannedFor(learner.id, lagos(11)), []);
  });

  test('quiet learners: once at 5 days, nothing after 14, one last message on day 21', async () => {
    const learner = await signUp(new Date('2031-05-01T09:00:00+01:00'));
    await quiz(learner.id, lagos(1, '12:00'));
    const sent: Array<[number, string[]]> = [];
    for (let day = 2; day <= 28; day += 1) {
      const kinds = await plannedFor(learner.id, lagos(day));
      if (kinds.length > 0) sent.push([day, kinds]);
      await sendFlowNudges({ now: lagos(day) });
    }
    assert.deepEqual(sent, [
      [6, ['comeback']],
      [22, ['last_message']],
    ]);
  });

  test('Sunday: how did your week go, unless the check is done', async () => {
    const learner = await signUp(new Date('2031-05-01T09:00:00+01:00'));
    await quiz(learner.id, lagos(12, '12:00'));
    // 15 June 2031 is a Sunday.
    assert.deepEqual(await plannedFor(learner.id, lagos(14)), []);
    assert.deepEqual(await plannedFor(learner.id, lagos(15)), ['week_check']);
    await prisma.selfCheck.create({
      data: { userId: learner.id, weekStart: '2031-06-09', confidence: 3, hardest: 'Algebra' },
    });
    assert.deepEqual(await plannedFor(learner.id, lagos(15)), []);
  });

  test('a month of sweeps never gives anyone two nudges in a day', async () => {
    const learners = [];
    for (let i = 0; i < 4; i += 1) learners.push(await signUp(lagos(1, '08:00')));
    const [, quick, steady, lapsed] = learners;
    await quiz(quick.id, lagos(1, '08:30'));
    for (let day = 1; day <= 28; day += 2) await quiz(steady.id, lagos(day, '12:00'));
    for (let day = 1; day <= 4; day += 1) await quiz(lapsed.id, lagos(day, '12:00'));

    for (let day = 1; day <= 28; day += 1) {
      for (const time of ['06:30', '09:05', '13:05', '17:05', '18:05', '20:35', '21:30']) await runStudentMessages(lagos(day, time));
    }
    const notes = await prisma.notification.findMany({
      where: { userId: { in: learners.map((learner) => learner.id) } },
      select: { userId: true, createdAt: true },
    });
    const days = notes.map((note) => `${note.userId} ${new Date(note.createdAt.getTime() + 3_600_000).toISOString().slice(0, 10)}`);
    assert.ok(notes.length >= 8, `expected some nudges, got ${notes.length}`);
    assert.equal(new Set(days).size, days.length);
    assert.ok(notes.every((note) => !isQuietHour(note.createdAt)));
  });
});
