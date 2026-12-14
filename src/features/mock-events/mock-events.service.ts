import { Prisma, QuizAttemptStatus, QuizMode, type MockEntry, type MockEvent } from '@prisma/client';
import { AppError } from '../../lib/http';
import { prisma } from '../../lib/prisma';
import { createTtlCache } from '../../lib/ttl-cache';
import { getPlanRow, priceOf } from '../billing/plans';
import { publicTimetable } from '../classes/classes.service';
import { type DailyIdentity } from '../daily/daily.service';
import { UTME_ENGLISH_SLUG } from '../quiz/quiz.schemas';
import { addTopicStats, isIncomplete, type TopicBreakdown } from '../quiz/quiz.service';
import { eventSubjects, EXAM_SLUG, MINUTES, OTHER_SUBJECTS, TOTAL_QUESTIONS, type MockQuestion, type MockSubject } from './papers';
import { OFFER_PRODUCT } from './offer';

/*
 * The mini-mock link for a webinar or a school visit. Open to visitors: the
 * result is theirs at once, and moves to their account when they make one. The
 * 20 minutes run on the server, and everyone gets the same questions.
 */
// Slow connections: answers this soon after the time still count as in time.
const GRACE_MS = 30_000;
const WEAK_TOPICS = 3;

type Identity = DailyIdentity;

const eventCache = createTtlCache<MockEvent | null>(30_000, 50);
const classCache = createTtlCache<{ subject: string; startsAt: Date } | null>(60_000, 1);

/** Call after an admin changes an event. */
export const forgetEvents = () => eventCache.clear();

async function findEvent(code: string) {
  const key = code.trim().toUpperCase();
  const event = await eventCache.get(key, () => prisma.mockEvent.findUnique({ where: { code: key } }));
  if (!event) throw new AppError(404, 'We do not know this link. Check it and try again.', 'EVENT_UNKNOWN');
  return event;
}

const nextClass = () =>
  classCache.get('next', async () => {
    const first = (await publicTimetable()).classes[0];
    return first ? { subject: first.subjectName, startsAt: first.startsAt } : null;
  });

function findEntry(eventId: string, { userId, guestKey }: Identity) {
  if (userId) return prisma.mockEntry.findUnique({ where: { eventId_userId: { eventId, userId } } });
  if (guestKey) return prisma.mockEntry.findUnique({ where: { eventId_guestKey: { eventId, guestKey } } });
  return null;
}

/** The entry's questions, subject by subject in the order chosen. */
function questionsOf(entry: Pick<MockEntry, 'subjectSlugs'>, subjects: Map<string, MockSubject>) {
  return entry.subjectSlugs.flatMap((slug) => subjects.get(slug)?.questions ?? []);
}

// ---------------------------------------------------------------------------
// What the page shows
// ---------------------------------------------------------------------------

function eventView(event: MockEvent, subjects: Map<string, MockSubject>, now: number) {
  return {
    code: event.code,
    name: event.name,
    status: now < event.startsAt.getTime() ? ('soon' as const) : now < event.endsAt.getTime() ? ('open' as const) : ('closed' as const),
    startsAt: event.startsAt,
    endsAt: event.endsAt,
    minutes: MINUTES,
    questions: TOTAL_QUESTIONS,
    choose: OTHER_SUBJECTS,
    subjects: [...subjects.values()].map(({ slug, name }) => ({ slug, name, always: slug === UTME_ENGLISH_SLUG })),
  };
}

const worst = (a: { attempted: number; correct: number }, b: { attempted: number; correct: number }) =>
  b.attempted - b.correct - (a.attempted - a.correct) || a.correct / a.attempted - b.correct / b.attempted;

/**
 * The topics to work on first: the worst one of each subject, weakest subject
 * first. A topic has one or two questions here, so the subject says more.
 */
export function weakestTopics(breakdown: TopicBreakdown[], count = WEAK_TOPICS) {
  const subjects = new Map<string, TopicBreakdown[]>();
  for (const topic of breakdown) {
    const subject = topic.subjectId ?? '';
    subjects.set(subject, [...(subjects.get(subject) ?? []), topic]);
  }
  const missed = [...subjects.values()]
    .map((topics) => ({
      rate: topics.reduce((sum, topic) => sum + topic.correct, 0) / topics.reduce((sum, topic) => sum + topic.attempted, 0),
      topics: topics.filter((topic) => topic.correct < topic.attempted).sort(worst),
    }))
    .sort((a, b) => a.rate - b.rate);
  const rounds = Math.max(0, ...missed.map(({ topics }) => topics.length));
  return Array.from({ length: rounds }, (_, round) => missed.flatMap(({ topics }) => topics[round] ?? []))
    .flat()
    .slice(0, count);
}

const explained = ({ id, text, options, correctOptionId, explanation, topic }: MockQuestion, yourAnswer: string | null) => ({
  id,
  text,
  options,
  correctOptionId,
  explanation,
  topic: topic.name,
  yourAnswer,
});

async function resultView(event: MockEvent, entry: MockEntry, subjects: Map<string, MockSubject>, now: number) {
  const answers = (entry.answers ?? {}) as Record<string, string>;
  const questions = questionsOf(entry, subjects);
  const breakdown = (entry.topicBreakdown ?? []) as TopicBreakdown[];
  const weak = weakestTopics(breakdown);
  const wrong = questions.filter((question) => answers[question.id] !== question.correctOptionId);
  // One worked answer straight away, from the weakest topic, on a question they tried if there is one.
  const example =
    weak
      .flatMap((topic) => wrong.filter((question) => question.topic.id === topic.topicId && question.explanation))
      .sort((a, b) => Number(Boolean(answers[b.id])) - Number(Boolean(answers[a.id])))[0] ?? null;
  const plan = await getPlanRow(OFFER_PRODUCT);
  const usual = priceOf(plan);
  const offered = event.offerPrice !== null && event.offerEndsAt !== null && event.offerEndsAt.getTime() > now && event.offerPrice < usual;

  return {
    score: entry.correctCount ?? 0,
    total: entry.totalQuestions,
    percent: Math.round(((entry.correctCount ?? 0) / Math.max(1, entry.totalQuestions)) * 100),
    late: entry.submittedAt!.getTime() > entry.expiresAt.getTime() + GRACE_MS,
    answered: Object.keys(answers).length,
    subjects: entry.subjectSlugs.flatMap((slug) => {
      const subject = subjects.get(slug);
      if (!subject) return [];
      return [
        {
          name: subject.name,
          correct: subject.questions.filter((question) => answers[question.id] === question.correctOptionId).length,
          total: subject.questions.length,
        },
      ];
    }),
    weakTopics: weak.map(({ name, subjectId, attempted, correct }) => ({
      name,
      subject: [...subjects.values()].find((subject) => subject.id === subjectId)?.name ?? '',
      correct,
      total: attempted,
    })),
    example: example && explained(example, answers[example.id] ?? null),
    // The full review is in the learner's own practice history.
    attemptId: entry.attemptId,
    offer: offered ? { price: event.offerPrice!, usualPrice: usual, days: plan.days, endsAt: event.offerEndsAt! } : null,
    nextClass: await nextClass(),
  };
}

async function stateFor(event: MockEvent, entry: MockEntry | null) {
  const now = Date.now();
  const subjects = await eventSubjects(event);
  const view = { event: eventView(event, subjects, now), now: new Date(now) };
  if (!entry) return { ...view, status: 'new' as const };
  if (entry.submittedAt) return { ...view, status: 'finished' as const, result: await resultView(event, entry, subjects, now) };
  return {
    ...view,
    status: 'playing' as const,
    secondsLeft: Math.max(0, Math.round((entry.expiresAt.getTime() - now) / 1000)),
    // The correct answers never leave the server until the paper is handed in.
    paper: entry.subjectSlugs.flatMap((slug) => {
      const subject = subjects.get(slug);
      return subject ? [{ slug, name: subject.name, questions: subject.questions.map(({ id, text, options }) => ({ id, text, options })) }] : [];
    }),
  };
}

export async function getMockState(code: string, identity: Identity) {
  const event = await findEvent(code);
  return stateFor(event, await findEntry(event.id, identity));
}

// ---------------------------------------------------------------------------
// Taking it
// ---------------------------------------------------------------------------

export async function startMock(code: string, identity: Identity, input: { subjects: string[]; source?: string }) {
  const event = await findEvent(code);
  if (!identity.userId && !identity.guestKey) throw new AppError(400, 'This browser could not start the mock. Please refresh the page.');
  // Pressed twice, or a lost reply: the paper that was already started carries on.
  const started = await findEntry(event.id, identity);
  if (started) return stateFor(event, started);

  const now = new Date();
  if (now < event.startsAt) throw new AppError(409, 'This mini-mock has not opened yet.', 'EVENT_SOON');
  if (now >= event.endsAt) throw new AppError(409, 'This mini-mock has closed.', 'EVENT_CLOSED');
  const subjects = await eventSubjects(event);
  const chosen = [...new Set(input.subjects)].filter((slug) => slug !== UTME_ENGLISH_SLUG && subjects.has(slug));
  if (chosen.length !== OTHER_SUBJECTS) throw new AppError(400, `Choose ${OTHER_SUBJECTS} subjects besides Use of English.`);
  const subjectSlugs = [UTME_ENGLISH_SLUG, ...chosen];

  const entry = await prisma.mockEntry
    .create({
      data: {
        eventId: event.id,
        userId: identity.userId,
        guestKey: identity.guestKey,
        source: input.source?.toLowerCase() || null,
        subjectSlugs,
        startedAt: now,
        expiresAt: new Date(now.getTime() + MINUTES * 60 * 1000),
        totalQuestions: questionsOf({ subjectSlugs }, subjects).length,
      },
    })
    .catch(async (error) => {
      const mine = error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002' ? await findEntry(event.id, identity) : null;
      if (mine) return mine;
      throw error;
    });
  return stateFor(event, entry);
}

/** Marks the paper. Sending it twice gives the same result. */
export async function submitMock(code: string, identity: Identity, given: Record<string, string>) {
  const event = await findEvent(code);
  const entry = await findEntry(event.id, identity);
  if (!entry) throw new AppError(404, 'You have not started this mini-mock on this device.', 'NOT_STARTED');
  if (entry.submittedAt) return stateFor(event, entry);

  const answers: Record<string, string> = {};
  const topics = new Map<string, TopicBreakdown>();
  let correctCount = 0;
  const questions = questionsOf(entry, await eventSubjects(event));
  for (const { id, topic, correctOptionId } of questions) {
    if (given[id] !== undefined) answers[id] = given[id];
    const correct = given[id] === correctOptionId;
    const row = topics.get(topic.id) ?? { topicId: topic.id, subjectId: topic.subjectId, name: topic.name, attempted: 0, correct: 0 };
    row.attempted += 1;
    if (correct) {
      row.correct += 1;
      correctCount += 1;
    }
    topics.set(topic.id, row);
  }

  await prisma.mockEntry.updateMany({
    where: { id: entry.id, submittedAt: null },
    data: { submittedAt: new Date(), answers, correctCount, totalQuestions: questions.length, topicBreakdown: [...topics.values()] },
  });
  await saveToHistory(entry.id);
  return stateFor(event, await prisma.mockEntry.findUnique({ where: { id: entry.id } }));
}

/**
 * Puts a learner's result in their practice history, where every answer is
 * explained and the weak topics feed their practice. A paper with almost
 * nothing answered says nothing about them, so it is left out.
 */
async function saveToHistory(entryId: string) {
  const exam = await prisma.exam.findUnique({ where: { slug: EXAM_SLUG }, select: { id: true } });
  await prisma.$transaction(async (db) => {
    const entry = await db.mockEntry.findUnique({ where: { id: entryId }, include: { event: true } });
    if (!entry?.userId || !entry.submittedAt || entry.attemptId) return;
    const answers = (entry.answers ?? {}) as Record<string, string>;
    if (isIncomplete(Object.keys(answers).length, entry.totalQuestions)) return;
    const subjects = await eventSubjects(entry.event);
    const questions = questionsOf(entry, subjects);
    const subjectIds = entry.subjectSlugs.flatMap((slug) => subjects.get(slug)?.id ?? []);
    const breakdown = (entry.topicBreakdown ?? []) as TopicBreakdown[];
    const attempt = await db.quizAttempt.create({
      data: {
        userId: entry.userId,
        examId: exam?.id ?? null,
        subjectId: subjectIds[0],
        subjectIds,
        mode: QuizMode.MOCK,
        status: QuizAttemptStatus.SUBMITTED,
        questionIds: questions.map((question) => question.id),
        totalQuestions: entry.totalQuestions,
        timeLimitSecs: MINUTES * 60,
        startedAt: entry.startedAt,
        begunAt: entry.startedAt,
        expiresAt: entry.expiresAt,
        submittedAt: entry.submittedAt,
        correctCount: entry.correctCount,
        scorePercent: Math.round(((entry.correctCount ?? 0) / Math.max(1, entry.totalQuestions)) * 100),
        timedOut: entry.submittedAt.getTime() > entry.expiresAt.getTime() + GRACE_MS,
        answers,
        topicBreakdown: breakdown,
      },
    });
    // Two requests at once: only the first keeps its copy.
    const { count } = await db.mockEntry.updateMany({ where: { id: entry.id, attemptId: null }, data: { attemptId: attempt.id } });
    if (count === 0) {
      await db.quizAttempt.delete({ where: { id: attempt.id } });
      return;
    }
    await addTopicStats(db, { learnerId: entry.userId, userId: entry.userId, breakdown });
  });
}

/** After signing up or logging in: what this browser did as a visitor moves to the account. */
export async function claimMock(code: string, userId: string, guestKey: string) {
  const event = await findEvent(code);
  const [guest, own] = await Promise.all([
    findEntry(event.id, { userId: null, guestKey }),
    findEntry(event.id, { userId, guestKey: null }),
  ]);
  if (!guest || own) return { claimed: false };
  const { count } = await prisma.mockEntry.updateMany({ where: { id: guest.id, guestKey }, data: { userId, guestKey: null, claimedAt: new Date() } });
  if (count > 0) await saveToHistory(guest.id);
  return { claimed: count > 0 };
}
