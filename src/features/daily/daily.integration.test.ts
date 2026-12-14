// Must come first: it points the app at the test database.
import { integrationEnabled as enabled } from '../quiz/integration-test-env';
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { QuestionStatus } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { invalidateQuizCaches } from '../quiz/quiz.cache';
import { lagosToday } from '../quiz/quiz-rewards.service';
import { DAILY_TOTAL, dailyPlanSchema, loadDailyQuestions, pickQuestions, saveDailyPlan, suitsDaily, type DailyPlan } from './daily-questions';
import { answerDaily, getDailyState, startDaily } from './daily.service';

/*
 * The Daily drawn from the main bank (P3-4): the right exam and subjects, no
 * repeats until every question has been used, and never short of questions.
 *
 *   QUIZ_TEST_DATABASE_URL=postgresql://.../quiz_test npx tsx --test src/features/daily/daily.integration.test.ts
 */

const options = (right = 'right') => ['A', 'B', 'C', 'D'].map((id, i) => ({ id, text: i === 0 ? right : `wrong ${i}` }));
const PLAN: DailyPlan = { examSlug: 'daily-exam', subjects: [{ slug: 'daily-english', count: 6 }, { slug: 'daily-maths', count: 4 }] };

describe('what suits the Daily', () => {
  const suits = (text: string, list = options()) => suitsDaily({ text, options: list });

  test('a short question that stands on its own does', () => {
    assert.equal(suits('Choose the option nearest in meaning to the underlined word. He was CANDID.'), true);
    assert.equal(suits('Find the range of the following set of numbers: 1, 4, 9.'), true);
    assert.equal(suits('Simplify |x - 3| when x = 1.'), true);
  });

  test('one that needs a passage, a picture, a table or a set book does not', () => {
    for (const text of [
      'According to the passage, what did he do?',
      'In the diagram above, find angle PQR.',
      'Use the graph above to find p and q.',
      'Who, according to the novel, translated the Bible?',
      'Marks | 1 | 2 | 3. Find the mode.',
      'Find the mode. \\(\\begin{array}{c|c} x & 1 \\end{array}\\)',
      'If the angle is 70&ordm;, find x.',
      'long '.repeat(80),
    ]) {
      assert.equal(suits(text), false, text);
    }
    assert.equal(suits('Five options?', [...options(), { id: 'E', text: 'fifth' }]), false);
  });

  test('a plan must add up and name each subject once', () => {
    assert.equal(dailyPlanSchema.safeParse(PLAN).success, true);
    assert.equal(dailyPlanSchema.safeParse({ ...PLAN, subjects: [{ slug: 'a', count: 9 }] }).success, false);
    assert.equal(dailyPlanSchema.safeParse({ ...PLAN, subjects: [{ slug: 'a', count: 5 }, { slug: 'a', count: 5 }] }).success, false);
  });
});

describe('the Daily from the main bank', { skip: !enabled }, () => {
  const subjects: Record<string, string> = {};
  let examId: string;
  let otherExamId: string;

  async function add(subject: string, count: number, change: Record<string, unknown> = {}, topic = 'topic-1') {
    const subjectId = subjects[subject];
    const { id: topicId } = await prisma.topic.upsert({
      where: { subjectId_slug: { subjectId, slug: topic } },
      update: {},
      create: { subjectId, slug: topic, name: topic },
    });
    const made: string[] = [];
    for (let i = 0; i < count; i += 1) {
      const row = await prisma.question.create({
        data: {
          examId, subjectId, topicId,
          text: `${subject} question ${made.length} in ${topic} ${JSON.stringify(change)}`,
          options: options(), correctOptionId: 'A', explanation: 'Because.', status: QuestionStatus.PUBLISHED,
          ...change,
        },
      });
      made.push(row.id);
    }
    return made;
  }

  async function clear() {
    await prisma.dailyQuiz.deleteMany();
    invalidateQuizCaches();
    await prisma.dailySettings.deleteMany();
    await prisma.dailyQuestion.deleteMany({ where: { sourceKey: { startsWith: 'daily-test' } } });
    await prisma.question.deleteMany({ where: { subject: { slug: { startsWith: 'daily-' } } } });
  }

  before(async () => {
    examId = (await prisma.exam.upsert({ where: { slug: 'daily-exam' }, update: {}, create: { slug: 'daily-exam', name: 'Daily exam' } })).id;
    otherExamId = (await prisma.exam.upsert({ where: { slug: 'daily-other' }, update: {}, create: { slug: 'daily-other', name: 'Other' } })).id;
    for (const slug of ['daily-english', 'daily-maths', 'daily-history']) {
      subjects[slug] = (await prisma.subject.upsert({ where: { slug }, update: {}, create: { slug, name: slug } })).id;
    }
  });
  beforeEach(clear);
  after(async () => {
    await clear();
    await prisma.subject.deleteMany({ where: { slug: { startsWith: 'daily-' } } });
    await prisma.exam.deleteMany({ where: { slug: { startsWith: 'daily-' } } });
    await prisma.$disconnect();
  });

  const play = async (n: number) => {
    const questionIds = await pickQuestions(PLAN);
    await prisma.dailyQuiz.create({ data: { day: `2020-01-${String(n).padStart(2, '0')}`, number: n, questionIds } });
    return questionIds;
  };

  test('takes the chosen exam and subjects, and only questions that suit it', async () => {
    const good = [...(await add('daily-english', 6)), ...(await add('daily-maths', 4))];
    await add('daily-history', 20);
    await add('daily-english', 2, { examId: otherExamId });
    await add('daily-english', 2, { status: QuestionStatus.DRAFT });
    await add('daily-english', 2, { imageUrl: '/question-images/x.png' });
    await add('daily-maths', 2, { explanation: null });
    await add('daily-english', 2, {}, 'comprehension');

    assert.deepEqual((await pickQuestions(PLAN)).sort(), good.sort());
  });

  test('uses every question once before one comes back, oldest first, and never runs out', async () => {
    await add('daily-english', 12);
    await add('daily-maths', 8);
    const [first, second, third, fourth] = [await play(1), await play(2), await play(3), await play(4)];

    assert.equal(new Set([...first, ...second]).size, 20);
    assert.deepEqual(third.slice().sort(), first.slice().sort());
    assert.deepEqual(fourth.slice().sort(), second.slice().sort());
  });

  test('spreads over topics and never asks the same wording twice', async () => {
    await add('daily-english', 20);
    for (const topic of ['a', 'b', 'c', 'd', 'e']) await add('daily-english', 1, {}, topic);
    await add('daily-maths', 3, { text: 'The same question?' });
    await add('daily-maths', 3);

    const rows = await prisma.question.findMany({ where: { id: { in: await pickQuestions(PLAN) } }, include: { topic: true } });
    assert.equal(rows.length, DAILY_TOTAL);
    assert.equal(new Set(rows.filter((row) => row.subjectId === subjects['daily-english']).map((row) => row.topic.slug)).size, 6);
    assert.equal(rows.filter((row) => row.text === 'The same question?').length, 1);
  });

  test('real past questions come before the others', async () => {
    await add('daily-english', 10);
    const past = [...(await add('daily-english', 4, { year: 2019 }, 'a')), ...(await add('daily-english', 2, { year: 2020 }, 'b'))];
    await add('daily-maths', 4);
    const picked = await pickQuestions(PLAN);
    assert.equal(past.every((id) => picked.includes(id)), true);
  });

  test('another chosen subject fills in when one is short', async () => {
    await add('daily-english', 20);
    await add('daily-maths', 1);
    assert.equal((await pickQuestions(PLAN)).length, DAILY_TOTAL);
  });

  test('an admin cannot choose a subject without enough questions', async () => {
    await add('daily-english', 6);
    await add('daily-maths', 3);
    await assert.rejects(saveDailyPlan(PLAN), /has only 3 questions/);
    await add('daily-maths', 1, {}, 'more');
    assert.deepEqual(await saveDailyPlan(PLAN), PLAN);
  });

  test('can be played to the end, without the answer showing before then', async () => {
    await add('daily-english', 6);
    await add('daily-maths', 4);
    await saveDailyPlan(PLAN);

    const fresh = await getDailyState({ userId: null, guestKey: null });
    assert.equal(fresh.status, 'new');
    assert.deepEqual('subjects' in fresh && fresh.subjects, ['daily-english', 'daily-maths']);

    let state = await startDaily({ userId: null, guestKey: null });
    const identity = { userId: null, guestKey: state.guestKey };
    while (state.status === 'playing') {
      assert.equal(JSON.stringify(state).includes('correctOptionId'), false);
      state = await answerDaily(identity, { questionId: state.question.id, optionId: 'A' });
    }
    assert.equal(state.status, 'finished');
    if (state.status !== 'finished') return;
    assert.equal(state.result.score, DAILY_TOTAL);
    assert.equal(state.result.players, 1);
    assert.equal(state.result.review[0].source, 'bank');
  });

  test('a quiz made from the old pool still works on the day of the change', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const row = await prisma.dailyQuestion.create({
        data: { sourceKey: `daily-test-${i}`, category: ['english', 'maths', 'history'][i], text: `Old ${i}`, options: options(), correctOptionId: 'A' },
      });
      ids.push(row.id);
    }
    await prisma.dailyQuiz.create({ data: { day: lagosToday(), number: 1, questionIds: ids } });

    const rows = await loadDailyQuestions(ids);
    assert.deepEqual(rows.map((row) => [row.source, row.subject, row.seconds]), [['daily', 'English', 20], ['daily', 'Maths', 40], ['daily', 'History', 20]]);
    const state = await startDaily({ userId: null, guestKey: null });
    assert.equal(state.status === 'playing' && state.question.subject, 'English');
  });
});
