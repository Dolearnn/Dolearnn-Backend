import type { Prisma } from '@prisma/client';
import { SENT_TO_LEARNER, actionWords, failureWords, statusOf } from './activity-words';

/*
 * A learner's days as a short story: "Practised Mathematics, 8/10. Asked the
 * AI to explain a question (3 times)." Pure, so it can be tested on its own.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const LAGOS_OFFSET_MS = 60 * 60 * 1000;

export type StoryEvent = { action: string; outcome: string; summary: string; metadata: Prisma.JsonValue; createdAt: Date };

export type StoryQuiz = {
  subject: string;
  isDaily: boolean;
  isUtme: boolean;
  isReview: boolean;
  isRetake: boolean;
  isMock: boolean;
  isFirst: boolean;
  startedAt: Date;
  submittedAt: Date | null;
  correct: number | null;
  total: number;
};

export type StoryLine = { at: string; kind: 'did' | 'problem' | 'sent'; text: string };
export type StoryDay =
  | { kind: 'day'; date: string; lines: StoryLine[] }
  /** Days in a row with nothing at all, oldest and newest. */
  | { kind: 'quiet'; from: string; to: string; days: number };

// Told by the quizzes themselves, with scores, or too small to tell.
const LEFT_OUT = new Set([
  'PAGE_VIEWED',
  'API_REQUEST',
  'QUIZ_STARTED',
  'QUIZ_SUBMITTED',
  'DAILY_STARTED',
  'DAILY_ANSWERED',
  'NOTIFICATION_READ',
  'NOTIFICATIONS_ALL_READ',
  'SIGNED_OUT',
]);

/** yyyy-mm-dd of the Lagos day. */
export function lagosDate(date: Date) {
  return new Date(date.getTime() + LAGOS_OFFSET_MS).toISOString().slice(0, 10);
}

function quizWords(quiz: StoryQuiz) {
  if (!quiz.submittedAt) return `Started ${quiz.isUtme ? 'a full UTME paper' : quiz.subject} but did not finish`;
  const score = `${quiz.correct ?? 0}/${quiz.total}`;
  if (quiz.isFirst) return `First quiz: ${quiz.isUtme ? 'a full UTME paper' : quiz.subject}, ${score}`;
  if (quiz.isDaily) return `Played the Daily, ${score}`;
  if (quiz.isUtme) return `Took a full UTME paper, ${score}`;
  if (quiz.isRetake) return `Retook weak topics in ${quiz.subject}, ${score}`;
  if (quiz.isReview) return `Went over past mistakes in ${quiz.subject}, ${score}`;
  return `${quiz.isMock ? 'Took a mock in' : 'Practised'} ${quiz.subject}, ${score}`;
}

function eventLine(event: StoryEvent): Omit<StoryLine, 'at'> | null {
  if (event.outcome === 'FAILED') {
    // A free limit is told by its own row.
    if (statusOf(event) === 402) return null;
    const { title, reason } = failureWords(event);
    return { kind: 'problem', text: reason ? `${title}: ${reason}` : title };
  }
  if (LEFT_OUT.has(event.action)) return null;
  return { kind: event.action === SENT_TO_LEARNER ? 'sent' : 'did', text: actionWords(event) };
}

export function buildStory(input: {
  from: Date;
  to: Date;
  events: StoryEvent[];
  quizzes: StoryQuiz[];
  /** Lagos days with a page view. */
  visits: string[];
}): StoryDay[] {
  const lines = [
    ...input.quizzes.map((quiz) => ({ when: quiz.submittedAt ?? quiz.startedAt, kind: 'did' as const, text: quizWords(quiz) })),
    ...input.events.flatMap((event) => {
      const line = eventLine(event);
      return line ? [{ when: event.createdAt, ...line }] : [];
    }),
  ].sort((a, b) => a.when.getTime() - b.when.getTime());

  // The same thing again on the same day is one line with a count.
  const byDay = new Map<string, Map<string, { line: StoryLine; times: number }>>();
  for (const { when, kind, text } of lines) {
    const day = lagosDate(when);
    const said = byDay.get(day) ?? new Map<string, { line: StoryLine; times: number }>();
    const before = said.get(text);
    if (before) before.times += 1;
    else said.set(text, { line: { at: when.toISOString(), kind, text }, times: 1 });
    byDay.set(day, said);
  }

  const visited = new Set(input.visits);
  const story: StoryDay[] = [];
  const first = lagosDate(input.from);
  for (let at = input.to.getTime(); lagosDate(new Date(at)) >= first; at -= DAY_MS) {
    const date = lagosDate(new Date(at));
    const said = byDay.get(date);
    if (said) {
      story.push({
        kind: 'day',
        date,
        lines: [...said.values()].map(({ line, times }) => (times > 1 ? { ...line, text: `${line.text} (${times} times)` } : line)),
      });
    } else if (visited.has(date)) {
      story.push({ kind: 'day', date, lines: [] });
    } else {
      const last = story[story.length - 1];
      if (last?.kind === 'quiet') {
        last.from = date;
        last.days += 1;
      } else {
        story.push({ kind: 'quiet', from: date, to: date, days: 1 });
      }
    }
  }
  return story;
}
