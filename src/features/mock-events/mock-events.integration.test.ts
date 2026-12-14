// Must come first: it points the app at the test database.
import { integrationEnabled as enabled } from '../quiz/integration-test-env';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import { PlanProduct, QuestionStatus, Role, type User } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { assertCanStartQuiz, getMyBilling, recordOfflinePurchase } from '../billing/billing.service';
import { createEvent, listEvents, updateEvent, type EventInput } from './mock-events-admin.service';
import { claimMock, getMockState, startMock, submitMock, weakestTopics } from './mock-events.service';
import { eventOffer } from './offer';

/*
 * The 20-minute mini-mock for live events (M-3).
 *
 *   QUIZ_TEST_DATABASE_URL=postgresql://.../quiz_test npx tsx --test src/features/mock-events/mock-events.integration.test.ts
 */

const EMAIL = '@mock-event.test';
const MINUTE = 60 * 1000;
const SUBJECTS = ['use-of-english', 'mathematics', 'physics', 'chemistry', 'biology'];
const CHOSEN = ['mathematics', 'physics', 'chemistry'];
let seq = 0;

const guest = (guestKey = randomUUID()) => ({ userId: null, guestKey });
const learner = (user: User) => ({ userId: user.id, guestKey: null });

test('topics to work on come from the weakest subjects', () => {
  const topic = (topicId: string, subjectId: string, attempted: number, correct: number) => ({ topicId, subjectId, name: topicId, attempted, correct });
  const marked = [
    topic('spelling', 'english', 1, 0), topic('idioms', 'english', 8, 8),
    topic('waves', 'physics', 2, 0), topic('heat', 'physics', 5, 1),
    topic('acids', 'chemistry', 7, 4), topic('cells', 'biology', 7, 7),
  ];
  assert.deepEqual(weakestTopics(marked).map((row) => row.name), ['heat', 'acids', 'spelling']);
  assert.deepEqual(weakestTopics(marked.slice(0, 4)).map((row) => row.name), ['heat', 'spelling', 'waves']);
  assert.deepEqual(weakestTopics([topic('idioms', 'english', 9, 9)]), []);
});

describe('the live event mini-mock', { skip: !enabled }, () => {
  let admin: User;
  const times = (change: Partial<EventInput> = {}): EventInput => ({
    name: 'Test Webinar',
    startsAt: new Date(Date.now() - MINUTE),
    endsAt: new Date(Date.now() + 60 * MINUTE),
    offerPrice: 3500,
    offerEndsAt: new Date(Date.now() + 120 * MINUTE),
    ...change,
  });
  const make = async (change: Partial<EventInput> = {}) => {
    await createEvent(admin, times(change));
    return prisma.mockEvent.findFirstOrThrow({ where: { name: change.name ?? 'Test Webinar' }, orderBy: { createdAt: 'desc' } });
  };
  const student = () => prisma.user.create({ data: { email: `s${(seq += 1)}${EMAIL}`, name: 'Student', role: Role.STUDENT } });
  // The right answer is always A.
  const answersFor = (state: Awaited<ReturnType<typeof startMock>>, right: number) => {
    assert.equal(state.status, 'playing');
    const questions = state.status === 'playing' ? state.paper.flatMap((subject) => subject.questions) : [];
    return Object.fromEntries(questions.map((question, index) => [question.id, index < right ? 'A' : 'B']));
  };
  const clear = async () => {
    await prisma.mockEvent.deleteMany({ where: { name: { startsWith: 'Test ' } } });
    await prisma.user.deleteMany({ where: { email: { endsWith: EMAIL } } });
    await prisma.question.deleteMany({ where: { sourceKey: { startsWith: 'mock-event-' } } });
  };

  before(async () => {
    await clear();
    admin = await prisma.user.create({ data: { email: `admin${EMAIL}`, name: 'Admin', role: Role.ADMIN } });
    const exam = await prisma.exam.upsert({ where: { slug: 'jamb' }, update: { isActive: true }, create: { slug: 'jamb', name: 'JAMB' } });
    for (const slug of SUBJECTS) {
      const subject = await prisma.subject.upsert({ where: { slug }, update: { isActive: true }, create: { slug, name: slug } });
      for (const topicName of ['one', 'two']) {
        const topic = await prisma.topic.upsert({
          where: { subjectId_slug: { subjectId: subject.id, slug: topicName } },
          update: {},
          create: { subjectId: subject.id, slug: topicName, name: `${slug} ${topicName}` },
        });
        await prisma.question.createMany({
          data: Array.from({ length: 12 }, (_, i) => ({
            examId: exam.id,
            subjectId: subject.id,
            topicId: topic.id,
            sourceKey: `mock-event-${slug}-${topicName}-${i}`,
            text: `${slug} ${topicName} question ${i}`,
            options: ['A', 'B', 'C', 'D'].map((id) => ({ id, text: `option ${id}` })),
            correctOptionId: 'A',
            explanation: 'Because.',
            status: QuestionStatus.PUBLISHED,
          })),
        });
      }
    }
  });
  after(async () => {
    await clear();
    await prisma.$disconnect();
  });

  test('a visitor takes 30 questions in 20 minutes and gets a marked result', async () => {
    const event = await make();
    const me = guest();
    const fresh = await getMockState(event.code.toLowerCase(), me);
    assert.deepEqual([fresh.status, fresh.event.status, fresh.event.minutes, fresh.event.questions], ['new', 'open', 20, 30]);

    const started = await startMock(event.code, me, { subjects: CHOSEN, source: 'WhatsApp' });
    assert.ok(started.status === 'playing' && started.secondsLeft > 1190);
    assert.deepEqual(started.paper.map((subject) => subject.questions.length), [9, 7, 7, 7]);
    assert.ok(!JSON.stringify(started).includes('correctOptionId'), 'no answers while it runs');

    // Pressed again: the same paper and clock, not a new one.
    const again = await startMock(event.code, me, { subjects: ['biology', 'physics', 'chemistry'] });
    assert.deepEqual(again.status === 'playing' && again.paper, started.paper);

    const done = await submitMock(event.code, me, { ...answersFor(started, 12), 'not-in-the-paper': 'A' });
    assert.ok(done.status === 'finished');
    assert.deepEqual([done.result.score, done.result.total, done.result.percent, done.result.late], [12, 30, 40, false]);
    assert.equal(done.result.weakTopics.length, 3);
    assert.equal(done.result.example?.explanation, 'Because.');
    assert.equal(done.result.offer?.price, 3500);
    // A second send changes nothing.
    const twice = await submitMock(event.code, me, answersFor(started, 30));
    assert.equal(twice.status === 'finished' && twice.result.score, 12);
  });

  test('everyone gets the same questions, and the next event gets new ones', async () => {
    const event = await make();
    const [one, two] = [await startMock(event.code, guest(), { subjects: CHOSEN }), await startMock(event.code, guest(), { subjects: CHOSEN })];
    assert.deepEqual(one.status === 'playing' && one.paper, two.status === 'playing' && two.paper);
    const next = await make({ name: 'Test Next' });
    const before = new Set(Object.values(event.papers as Record<string, string[]>).flat());
    assert.equal((next.papers as Record<string, string[]>).mathematics.filter((id) => before.has(id)).length, 0);
  });

  test('opens and closes on time, and checks the subjects', async () => {
    const soon = await make({ name: 'Test Soon', startsAt: new Date(Date.now() + 10 * MINUTE) });
    await assert.rejects(startMock(soon.code, guest(), { subjects: CHOSEN }), /not opened/);
    const event = await make({ name: 'Test Closing' });
    await assert.rejects(startMock(event.code, guest(), { subjects: ['mathematics', 'mathematics', 'use-of-english'] }), /Choose 3 subjects/);
    const me = guest();
    const started = await startMock(event.code, me, { subjects: CHOSEN });
    await updateEvent(admin, event.id, times({ name: 'Test Closing', startsAt: new Date(Date.now() - 5 * MINUTE), endsAt: new Date(Date.now() - 1000) }));
    await assert.rejects(startMock(event.code, guest(), { subjects: CHOSEN }), /closed/);
    // Someone already writing can still hand in.
    assert.equal((await submitMock(event.code, me, answersFor(started, 5))).status, 'finished');
    await assert.rejects(getMockState('ZZZZZ', guest()), /do not know this link/);
  });

  test('after signing up the result moves to the account, once, and uses no free quiz', async () => {
    const event = await make();
    const me = guest();
    await submitMock(event.code, me, answersFor(await startMock(event.code, me, { subjects: CHOSEN, source: 'tiktok' }), 15));
    const user = await student();
    assert.deepEqual(await claimMock(event.code, user.id, me.guestKey), { claimed: true });
    assert.deepEqual(await claimMock(event.code, user.id, me.guestKey), { claimed: false });

    const state = await getMockState(event.code, learner(user));
    assert.ok(state.status === 'finished' && state.result.attemptId);
    const attempts = await prisma.quizAttempt.findMany({ where: { userId: user.id } });
    assert.deepEqual(attempts.map((row) => [row.scorePercent, row.status, row.subjectIds.length]), [[50, 'SUBMITTED', 4]]);
    assert.equal((await prisma.userTopicStat.aggregate({ where: { userId: user.id }, _sum: { attempted: true } }))._sum.attempted, 30);
    assert.equal((await getMyBilling(user)).usage.quizzesToday, 0);
    await assertCanStartQuiz(user, { utme: false });

    const row = (await listEvents()).events.find(({ id }) => id === event.id)!;
    assert.deepEqual([row.started, row.finished, row.joined, row.sources[0].source], [1, 1, 1, 'tiktok']);
  });

  test('a paper handed in almost empty does not enter the learner’s history', async () => {
    const event = await make();
    const user = await student();
    await startMock(event.code, learner(user), { subjects: CHOSEN });
    const done = await submitMock(event.code, learner(user), {});
    assert.ok(done.status === 'finished' && done.result.attemptId === null && done.result.score === 0);
    assert.equal(await prisma.quizAttempt.count({ where: { userId: user.id } }), 0);
  });

  test('the offer is for finishers who never paid, on the month plan, until it ends', async () => {
    const event = await make();
    const [user, other] = [await student(), await student()];
    const monthPrice = async (who: User) => (await getMyBilling(who)).products.find((row) => row.product === PlanProduct.PRO_MONTH)!;
    const usual = (await monthPrice(user)).price;

    const started = await startMock(event.code, learner(user), { subjects: CHOSEN });
    assert.equal(await eventOffer(user.id), null, 'not before finishing');
    await submitMock(event.code, learner(user), answersFor(started, 15));
    assert.deepEqual([(await monthPrice(user)).price, (await monthPrice(user)).fullPrice], [3500, usual]);
    assert.equal((await monthPrice(other)).price, usual, 'not for someone who was not there');

    assert.equal(await eventOffer(user.id, new Date(Date.now() + 121 * MINUTE)), null, 'it really ends');
    await recordOfflinePurchase(admin, { email: user.email, product: PlanProduct.PRO_MONTH, bankReference: `EVENT${(seq += 1)}X`, amount: 3500 });
    assert.equal(await eventOffer(user.id), null, 'first month only');
    assert.equal((await listEvents()).events.find(({ id }) => id === event.id)!.paid, 1);
  });

  test('an offer must be a real one', async () => {
    await assert.rejects(createEvent(admin, times({ offerPrice: 900_000 })), /less than the usual/);
    await assert.rejects(createEvent(admin, times({ offerEndsAt: null })), /both a price and the time/);
    await assert.rejects(createEvent(admin, times({ endsAt: new Date(Date.now() - 2 * MINUTE) })), /close after it opens/);
  });

  test('many people at once', async () => {
    const event = await make();
    const crowd = Array.from({ length: 60 }, () => guest());
    const results = await Promise.all(
      crowd.map(async (me) => submitMock(event.code, me, answersFor(await startMock(event.code, me, { subjects: CHOSEN }), 10))),
    );
    assert.ok(results.every((row) => row.status === 'finished' && row.result.score === 10));
    assert.equal(await prisma.mockEntry.count({ where: { eventId: event.id, submittedAt: { not: null } } }), 60);
  });
});
