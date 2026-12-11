// Must come first: it points the app at the test database.
import { integrationEnabled as enabled } from './integration-test-env';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { prisma } from '../../lib/prisma';
import { getMyBilling } from '../billing/billing.service';
import { dropTwins, invalidateQuizCaches } from './quiz.cache';
import {
  beginAttempt,
  getAttempt,
  getProgress,
  isIncomplete,
  sameTopics,
  startAttempt,
  submitAttempt,
} from './quiz.service';

/*
 * The Week 0 exam and quiz rules, run against a real database:
 *
 *   QUIZ_TEST_DATABASE_URL=postgresql://.../quiz_test npx tsx --test src/features/quiz/quiz.integration.test.ts
 *
 * The address must contain "test" (never production) and have the schema applied.
 */

describe('quiz rules that need no database', () => {
  test('one copy of each wording survives, whatever the spacing or case', () => {
    const rows = [
      { id: '1', text: 'Find x.' },
      { id: '2', text: '  find   X. ' },
      { id: '3', text: 'Find y.' },
    ];
    assert.deepEqual(dropTwins(rows).map((row) => row.id), ['1', '3']);
  });

  test('under 10% answered is incomplete; 10% or more is graded', () => {
    assert.equal(isIncomplete(0, 180), true);
    assert.equal(isIncomplete(17, 180), true);
    assert.equal(isIncomplete(18, 180), false);
    assert.equal(isIncomplete(0, 10), true);
    assert.equal(isIncomplete(1, 10), false);
  });

  test('topic sets match regardless of order', () => {
    assert.equal(sameTopics(['b', 'a'], ['a', 'b']), true);
    assert.equal(sameTopics(['a'], []), false);
  });
});

const TAG = 'itest-quiz';
const EMAIL_DOMAIN = '@quiz-itest.local';

describe('quiz integration', { skip: enabled ? false : 'set QUIZ_TEST_DATABASE_URL to a test database to run' }, () => {
  const ids: Record<string, string> = {};
  let serial = 0;

  async function makeUser(role: 'STUDENT' | 'TEACHER' = 'TEACHER') {
    serial += 1;
    const user = await prisma.user.create({
      data: { email: `u${serial}-${Date.now()}${EMAIL_DOMAIN}`, name: `Test ${serial}`, role },
      select: { id: true, role: true },
    });
    return user;
  }

  async function cleanUp() {
    await prisma.user.deleteMany({ where: { email: { endsWith: EMAIL_DOMAIN } } });
    await prisma.question.deleteMany({ where: { sourceKey: { startsWith: TAG } } });
    await prisma.subject.deleteMany({ where: { slug: { startsWith: TAG } } });
    await prisma.exam.deleteMany({ where: { slug: { startsWith: TAG } } });
  }

  const options = [
    { id: 'A', text: 'right' },
    { id: 'B', text: 'wrong' },
    { id: 'C', text: 'also wrong' },
    { id: 'D', text: 'wrong again' },
  ];

  before(async () => {
    await cleanUp();
    const exams = await Promise.all(
      ['jamb', 'waec', 'neco'].map((slug) =>
        prisma.exam.create({ data: { slug: `${TAG}-${slug}`, name: `ITEST ${slug}` } }),
      ),
    );
    ids.jamb = exams[0].id;
    const subject = await prisma.subject.create({
      data: {
        slug: `${TAG}-maths`,
        name: 'ITEST Maths',
        topics: { create: [{ slug: 'matrices', name: 'Matrices' }, { slug: 'algebra', name: 'Algebra' }] },
      },
      include: { topics: true },
    });
    ids.subject = subject.id;
    ids.matrices = subject.topics.find((topic) => topic.slug === 'matrices')!.id;
    ids.algebra = subject.topics.find((topic) => topic.slug === 'algebra')!.id;

    // Matrices is thin: 6 wordings, each copied into all three exams, as the
    // real bank does. Algebra has 30 wordings.
    const rows = [
      ...Array.from({ length: 6 }, (_, i) => ({ topicId: ids.matrices, text: `Matrices question ${i + 1}?` })),
      ...Array.from({ length: 30 }, (_, i) => ({ topicId: ids.algebra, text: `Algebra question ${i + 1}?` })),
    ];
    await prisma.question.createMany({
      data: exams.flatMap((exam) =>
        rows.map((row, i) => ({
          sourceKey: `${TAG}-${exam.slug}-${i}`,
          examId: exam.id,
          subjectId: subject.id,
          topicId: row.topicId,
          text: row.text,
          options,
          correctOptionId: 'A',
          status: 'PUBLISHED' as const,
        })),
      ),
    });
    invalidateQuizCaches();
  });

  after(async () => {
    await cleanUp();
    await prisma.$disconnect();
  });

  const allRight = (questions: { id: string }[]) => Object.fromEntries(questions.map((q) => [q.id, 'A']));
  const allWrong = (questions: { id: string }[]) => Object.fromEntries(questions.map((q) => [q.id, 'B']));

  test('a thin topic gives a shorter quiz with no repeated wording, and says so', async () => {
    const user = await makeUser();
    const started = await startAttempt(user, {
      subjectId: ids.subject,
      topicIds: [ids.matrices],
      count: 10,
      mode: 'PRACTICE',
    });
    const wordings = started.questions.map((question) => question.text);
    assert.equal(wordings.length, 6);
    assert.equal(new Set(wordings).size, 6);
    assert.deepEqual(started.shortened, { requested: 10, available: 6 });
  });

  test('a quiz with enough questions is not marked as shortened', async () => {
    const user = await makeUser();
    const started = await startAttempt(user, { subjectId: ids.subject, topicIds: [ids.algebra], count: 10, mode: 'PRACTICE' });
    assert.equal(started.questions.length, 10);
    assert.equal(new Set(started.questions.map((q) => q.text)).size, 10);
    assert.equal(started.shortened, null);
  });

  test('a paper handed in empty is Incomplete: no score, no weak topics, no progress, and the free quiz is handed back', async () => {
    const user = await makeUser('STUDENT');
    // Five empty hand-ins would use up a free day if they counted.
    for (let i = 0; i < 5; i += 1) {
      const started = await startAttempt(user, { subjectId: ids.subject, examId: ids.jamb, count: 10, mode: 'MOCK' });
      const view = await submitAttempt(user, started.attempt.id, { answers: {} });
      assert.ok('incomplete' in view, 'an empty hand-in is not graded');
      assert.equal(view.attempt.status, 'INCOMPLETE');
      assert.equal(view.incomplete.answered, 0);

      // Handing it in again, or opening it later, gives the same thing.
      const again = await submitAttempt(user, started.attempt.id, { answers: allRight(started.questions) });
      assert.ok('incomplete' in again);
      assert.ok('incomplete' in (await getAttempt(user, started.attempt.id)));
    }

    assert.equal(await prisma.userTopicStat.count({ where: { userId: user.id } }), 0);
    const saved = await prisma.quizAttempt.findMany({ where: { userId: user.id } });
    assert.ok(saved.every((attempt) => attempt.scorePercent === null && attempt.correctCount === null));
    const progress = await getProgress(user, {});
    assert.equal(progress.totalAttempts, 0);
    const billing = await getMyBilling({ id: user.id, role: user.role } as Parameters<typeof getMyBilling>[0]);
    assert.equal(billing.usage.quizzesToday, 0);

    // So a sixth quiz still starts, and answering it is graded as usual.
    const sixth = await startAttempt(user, { subjectId: ids.subject, examId: ids.jamb, count: 10, mode: 'PRACTICE' });
    const graded = await submitAttempt(user, sixth.attempt.id, { answers: { [sixth.questions[0].id]: 'A' } });
    assert.ok('result' in graded, 'one answer in ten is enough to be graded');
    assert.equal(graded.result.correctCount, 1);
  });

  test('a one-topic drill is never compared with a mixed quiz', async () => {
    const user = await makeUser();
    const mixed = await startAttempt(user, { subjectId: ids.subject, examId: ids.jamb, count: 10, mode: 'PRACTICE' });
    await submitAttempt(user, mixed.attempt.id, { answers: allWrong(mixed.questions) });

    const drill = await startAttempt(user, { subjectId: ids.subject, examId: ids.jamb, topicIds: [ids.algebra], count: 10, mode: 'PRACTICE' });
    const view = await submitAttempt(user, drill.attempt.id, { answers: allRight(drill.questions) });
    assert.ok('result' in view);
    assert.equal(view.result.scorePercent, 100);
    assert.equal(view.result.comparison, null);
  });

  test('two drills on the same topic are compared, on new questions only', async () => {
    const user = await makeUser();
    const input = { subjectId: ids.subject, examId: ids.jamb, topicIds: [ids.algebra], count: 10, mode: 'PRACTICE' as const };
    const first = await startAttempt(user, input);
    await submitAttempt(user, first.attempt.id, { answers: allWrong(first.questions) });

    const second = await startAttempt(user, input);
    const view = await submitAttempt(user, second.attempt.id, { answers: allRight(second.questions) });
    assert.ok('result' in view);
    assert.equal(view.result.comparison?.previousScorePercent, 0);
    assert.equal(view.result.comparison?.changePoints, 100);
    assert.equal(view.result.comparison?.repeatedQuestions, 0);
  });

  test('questions seen in the last two weeks are not proof of improvement', async () => {
    const user = await makeUser();
    // Matrices has only six questions, so the second drill can only repeat them.
    const input = { subjectId: ids.subject, examId: ids.jamb, topicIds: [ids.matrices], count: 6, mode: 'PRACTICE' as const };
    const first = await startAttempt(user, input);
    await submitAttempt(user, first.attempt.id, { answers: allWrong(first.questions) });

    const second = await startAttempt(user, input);
    const view = await submitAttempt(user, second.attempt.id, { answers: allRight(second.questions) });
    assert.ok('result' in view);
    assert.equal(view.result.scorePercent, 100);
    assert.equal(view.result.comparison, null, 'a 100% on questions already seen is not shown as +100');
  });

  test('another exam\'s copy of a question counts as seen too', async () => {
    const user = await makeUser();
    const withExam = await startAttempt(user, { subjectId: ids.subject, examId: ids.jamb, topicIds: [ids.matrices], count: 6, mode: 'PRACTICE' });
    await submitAttempt(user, withExam.attempt.id, { answers: allWrong(withExam.questions) });
    // No exam chosen: the pool may hold the WAEC or NECO copies of the same wording.
    const first = await startAttempt(user, { subjectId: ids.subject, topicIds: [ids.matrices], count: 6, mode: 'PRACTICE' });
    await submitAttempt(user, first.attempt.id, { answers: allWrong(first.questions) });
    const second = await startAttempt(user, { subjectId: ids.subject, topicIds: [ids.matrices], count: 6, mode: 'PRACTICE' });
    const view = await submitAttempt(user, second.attempt.id, { answers: allRight(second.questions) });
    assert.ok('result' in view);
    assert.equal(view.result.comparison, null);
  });

  test('the exam clock starts on "Start exam", once', async () => {
    const user = await makeUser();
    const started = await startAttempt(user, { subjectId: ids.subject, examId: ids.jamb, count: 10, mode: 'MOCK' });
    // The learner reads the rules for a while.
    const earlier = new Date(Date.now() - 5 * 60 * 1000);
    await prisma.quizAttempt.update({
      where: { id: started.attempt.id },
      data: { startedAt: earlier, expiresAt: new Date(earlier.getTime() + 600 * 1000) },
    });

    const begun = await beginAttempt(user, started.attempt.id);
    assert.ok(begun.attempt.begunAt);
    const left = begun.attempt.expiresAt!.getTime() - Date.now();
    assert.ok(left > 595 * 1000 && left <= 600 * 1000, 'the full ten minutes are left');

    const again = await beginAttempt(user, started.attempt.id);
    assert.equal(again.attempt.expiresAt!.getTime(), begun.attempt.expiresAt!.getTime());
  });
});
