import { QuestionStatus, type MockEvent } from '@prisma/client';
import { AppError } from '../../lib/http';
import { prisma } from '../../lib/prisma';
import { createTtlCache } from '../../lib/ttl-cache';
import { choose, suitableQuestions } from '../daily/daily-questions';
import { UTME_ENGLISH_SLUG } from '../quiz/quiz.schemas';

/*
 * The questions of a mini-mock: 30 in 20 minutes, the pace of the real JAMB
 * paper. Everyone answers the same 9 in Use of English, and the same 7 in each
 * of the three other subjects they choose. Picked once, when the event is made.
 */
export const EXAM_SLUG = 'jamb';
export const MINUTES = 20;
export const OTHER_SUBJECTS = 3;
const ENGLISH_QUESTIONS = 9;
const OTHER_QUESTIONS = 7;
export const TOTAL_QUESTIONS = ENGLISH_QUESTIONS + OTHER_SUBJECTS * OTHER_QUESTIONS;

export type Papers = Record<string, string[]>;

/** Questions for a new event, from every JAMB subject with enough of them. */
export async function pickPapers(): Promise<Papers> {
  const [past, subjects] = await Promise.all([
    prisma.mockEvent.findMany({ orderBy: { startsAt: 'asc' }, select: { startsAt: true, papers: true } }),
    prisma.subject.findMany({
      where: { isActive: true, questions: { some: { status: QuestionStatus.PUBLISHED, exam: { slug: EXAM_SLUG, isActive: true } } } },
      orderBy: { sortOrder: 'asc' },
      select: { slug: true },
    }),
  ]);
  const lastUsed = new Map(
    past.flatMap((event) => Object.values(event.papers as Papers).flatMap((ids) => ids.map((id) => [id, event.startsAt.toISOString()] as const))),
  );

  const papers: Papers = {};
  // One subject at a time: each reads its whole question bank.
  for (const { slug } of subjects) {
    const count = slug === UTME_ENGLISH_SLUG ? ENGLISH_QUESTIONS : OTHER_QUESTIONS;
    const ids = choose(await suitableQuestions(EXAM_SLUG, slug), count, lastUsed, new Set());
    if (ids.length === count) papers[slug] = ids;
  }
  if (!papers[UTME_ENGLISH_SLUG] || Object.keys(papers).length <= OTHER_SUBJECTS) {
    throw new AppError(400, 'The question bank does not have enough JAMB questions for a mini-mock yet.');
  }
  return papers;
}

export type MockQuestion = {
  id: string;
  subjectSlug: string;
  text: string;
  options: Array<{ id: string; text: string }>;
  correctOptionId: string;
  explanation: string | null;
  topic: { id: string; name: string; subjectId: string };
};
export type MockSubject = { id: string; slug: string; name: string; questions: MockQuestion[] };

// A whole hall opens the same event at once, so it is read from the database once.
const cache = createTtlCache<Map<string, MockSubject>>(5 * 60 * 1000, 5);

/** The event's subjects with their questions, English first, then by name. */
export function eventSubjects(event: Pick<MockEvent, 'id' | 'papers'>) {
  return cache.get(event.id, async () => {
    const papers = event.papers as Papers;
    const [subjects, questions] = await Promise.all([
      prisma.subject.findMany({ where: { slug: { in: Object.keys(papers) } }, select: { id: true, slug: true, name: true } }),
      prisma.question.findMany({
        where: { id: { in: Object.values(papers).flat() } },
        select: {
          id: true,
          text: true,
          options: true,
          correctOptionId: true,
          explanation: true,
          topic: { select: { id: true, name: true, subjectId: true } },
        },
      }),
    ]);
    const byId = new Map(questions.map((question) => [question.id, question]));
    const rank = (slug: string) => (slug === UTME_ENGLISH_SLUG ? 0 : 1);
    return new Map(
      subjects
        .sort((a, b) => rank(a.slug) - rank(b.slug) || a.name.localeCompare(b.name))
        .map((subject) => [
          subject.slug,
          {
            ...subject,
            // One deleted since the event was made is left out.
            questions: papers[subject.slug].flatMap((id) => {
              const question = byId.get(id);
              return question ? [{ ...question, subjectSlug: subject.slug, options: question.options as MockQuestion['options'] }] : [];
            }),
          },
        ]),
    );
  });
}
