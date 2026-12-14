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
  lagosDay,
  sameTopics,
  saveAnswers,
  startAttempt,
  submitAttempt,
} from './quiz.service';
import { examDateProblem, jambSubjectsProblem } from '../student/student.service';
import { chooseMission, sendDayTwoMissions } from '../reminders/day-two-mission';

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
    const labelled = ['a.svg', 'b.svg', 'a.svg'].map((imageUrl, i) => ({ id: String(i), text: 'The part labelled I is the', imageUrl }));
    assert.deepEqual(dropTwins(labelled).map((row) => row.id), ['0', '1']);
  });

  test('under 10% answered is incomplete; 10% or more is graded', () => {
    assert.equal(isIncomplete(0, 180), true);
    assert.equal(isIncomplete(17, 180), true);
    assert.equal(isIncomplete(18, 180), false);
    assert.equal(isIncomplete(0, 10), true);
    assert.equal(isIncomplete(1, 10), false);
  });

  test('JAMB alone needs Use of English plus exactly three subjects', () => {
    const four = ['use-of-english', 'mathematics', 'physics', 'chemistry'];
    assert.equal(jambSubjectsProblem(['JAMB UTME'], four), null);
    assert.match(jambSubjectsProblem(['JAMB UTME'], [...four, 'biology'])!, /exactly 3.*chose 4/);
    assert.match(jambSubjectsProblem(['JAMB UTME'], ['mathematics', 'physics', 'chemistry', 'biology'])!, /Use of English/);
    // Also writing WAEC: more subjects are normal, so the list is left alone.
    assert.equal(jambSubjectsProblem(['JAMB UTME', 'WAEC'], [...four, 'biology', 'economics']), null);
    // Post-UTME is not JAMB.
    assert.equal(jambSubjectsProblem(['Post-UTME'], ['mathematics']), null);
  });

  test('an exam date must be today or later, and not absurdly far away', () => {
    const now = new Date('2026-12-11T10:00:00Z');
    assert.match(examDateProblem('2020-05-01', now)!, /already passed/);
    assert.match(examDateProblem('2026-12-10', now)!, /already passed/);
    assert.equal(examDateProblem('2026-12-11', now), null);
    assert.equal(examDateProblem('2027-04-20', now), null);
    assert.match(examDateProblem('2031-01-01', now)!, /too far/);
    assert.equal(examDateProblem(null, now), null);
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
  test('opening a quiz and leaving uses no free quiz; the first answer does', async () => {
    const user = await makeUser('STUDENT');
    const quizzesToday = async () => (await getMyBilling(user as Parameters<typeof getMyBilling>[0])).usage.quizzesToday;
    const started = await startAttempt(user, { subjectId: ids.subject, examId: ids.jamb, count: 10, mode: 'PRACTICE' });
    assert.equal(await quizzesToday(), 0, 'opened, nothing answered');

    const first = started.questions[0];
    assert.deepEqual(await saveAnswers(user, started.attempt.id, { answers: { [first.id]: 'A' } }), { saved: true });
    assert.equal(await quizzesToday(), 1, 'counted from the first answer');
  });

  test('starting the same quiz again reopens the unfinished one, with its answers', async () => {
    const user = await makeUser('STUDENT');
    const choice = { subjectId: ids.subject, examId: ids.jamb, count: 10, mode: 'PRACTICE' as const };
    const started = await startAttempt(user, choice);
    assert.equal(started.resumed, false);
    const first = started.questions[0];
    await saveAnswers(user, started.attempt.id, { answers: { [first.id]: 'B', 'not-a-question': 'A' } });

    const again = await startAttempt(user, choice);
    assert.equal(again.resumed, true);
    assert.equal(again.attempt.id, started.attempt.id);
    assert.deepEqual(again.savedAnswers, { [first.id]: 'B' }, 'answers for other questions are dropped');

    // A reload gets the saved answers back too.
    const reloaded = await getAttempt(user, started.attempt.id);
    assert.ok('savedAnswers' in reloaded);
    assert.deepEqual(reloaded.savedAnswers, { [first.id]: 'B' });

    // A different length is a different quiz.
    const other = await startAttempt(user, { ...choice, count: 5 });
    assert.notEqual(other.attempt.id, started.attempt.id);

    // Once handed in, the same choice starts a fresh quiz, and saving is refused.
    await submitAttempt(user, started.attempt.id, { answers: allRight(started.questions) });
    assert.deepEqual(await saveAnswers(user, started.attempt.id, { answers: {} }), { saved: false });
    const fresh = await startAttempt(user, choice);
    assert.notEqual(fresh.attempt.id, started.attempt.id);
  });

  test('no answer is lost: late saves, a second phone, and a paper handed in after it expired', async () => {
    const user = await makeUser('STUDENT');
    const { attempt, questions } = await startAttempt(user, { subjectId: ids.subject, examId: ids.jamb, count: 10, mode: 'PRACTICE' });
    const right = allRight(questions);
    const [a, b, ...rest] = questions.map((question) => question.id);
    await saveAnswers(user, attempt.id, { answers: { [a]: right[a], [b]: right[b] } });
    // A request that was held up, or a phone that has seen only one answer.
    await saveAnswers(user, attempt.id, { answers: { [a]: right[a] } });
    const reloaded = await getAttempt(user, attempt.id);
    assert.ok('savedAnswers' in reloaded);
    assert.deepEqual(reloaded.savedAnswers, { [a]: right[a], [b]: right[b] });

    await prisma.quizAttempt.update({ where: { id: attempt.id }, data: { status: 'EXPIRED' } });
    const others = Object.fromEntries(rest.map((id) => [id, right[id]]));
    const [first, second] = await Promise.all([
      submitAttempt(user, attempt.id, { answers: others }),
      submitAttempt(user, attempt.id, { answers: others }),
    ]);
    assert.ok('result' in first && 'result' in second);
    assert.equal(first.result.correctCount, questions.length);
    const stats = await prisma.userTopicStat.aggregate({ where: { userId: user.id }, _sum: { attempted: true } });
    assert.equal(stats._sum.attempted, questions.length, 'counted once');
  });

  test('the day-2 mission goes once, to yesterday\'s sign-ups who have not practised today', async () => {
    const now = new Date(`${lagosDay(new Date())}T18:10:00+01:00`);
    const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const idle = await makeUser('STUDENT');
    const busy = await makeUser('STUDENT');
    const old = await makeUser('STUDENT');
    await prisma.user.updateMany({ where: { id: { in: [idle.id, busy.id] } }, data: { createdAt: yesterday } });
    await prisma.user.update({ where: { id: old.id }, data: { createdAt: new Date(now.getTime() - 5 * 24 * 60 * 60 * 1000) } });

    // "idle" got Matrices wrong yesterday; "busy" has practised today.
    const drill = await startAttempt(idle, { subjectId: ids.subject, topicIds: [ids.matrices], count: 6, mode: 'PRACTICE' });
    await submitAttempt(idle, drill.attempt.id, { answers: allWrong(drill.questions) });
    await prisma.quizAttempt.update({ where: { id: drill.attempt.id }, data: { submittedAt: yesterday } });
    const todays = await startAttempt(busy, { subjectId: ids.subject, count: 10, mode: 'PRACTICE' });
    await submitAttempt(busy, todays.attempt.id, { answers: allRight(todays.questions) });

    assert.deepEqual(await chooseMission(idle.id), { focus: 'Matrices', path: `/student/practice?mission=topic:${ids.matrices}` });

    const mine = [idle.id, busy.id, old.id];
    const sentTo = async () =>
      (await prisma.notification.findMany({ where: { userId: { in: mine }, title: { startsWith: "Today's mission" } } })).map((n) => n.userId);

    const dry = await sendDayTwoMissions({ now, dryRun: true });
    assert.ok(dry.planned.some((plan) => plan.title === "Today's mission: 5 questions on Matrices"));
    assert.deepEqual(await sentTo(), [], 'a dry run sends nothing');

    await sendDayTwoMissions({ now });
    assert.deepEqual(await sentTo(), [idle.id]);
    await sendDayTwoMissions({ now });
    assert.deepEqual(await sentTo(), [idle.id], 'never twice');
  });
});
