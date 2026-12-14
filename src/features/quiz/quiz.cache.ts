import { QuestionStatus, type DailyQuiz, type Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { createTtlCache } from '../../lib/ttl-cache';
import type { DailyQuestionRow } from '../daily/daily-questions';
import { UTME_ENGLISH_SLUG } from './quiz.schemas';
import { LITERATURE_SLUG, literatureSource, literatureWording } from './utme-literature';
import { englishPart, type PoolQuestion } from './utme-paper';

const CATALOG_TTL_MS = 5 * 60 * 1000;
const POOL_TTL_MS = 5 * 60 * 1000;
// Upper bound on how many question ids we hold in memory per exam/subject.
const MAX_POOL_SIZE = 10_000;

export type CatalogTopic = { id: string; slug: string; name: string };

export type CatalogSubject = {
  id: string;
  slug: string;
  name: string;
  topics: CatalogTopic[];
};

export type CatalogExam = {
  id: string;
  slug: string;
  name: string;
  description: string | null;
};

export type CatalogAvailability = {
  examId: string | null;
  subjectId: string;
  topicId: string;
  questionCount: number;
};

export type Catalog = {
  exams: CatalogExam[];
  subjects: CatalogSubject[];
  // How many published questions exist per exam/subject/topic, so the UI can
  // hide combinations that have nothing to practise yet.
  availability: CatalogAvailability[];
};

type CatalogIndex = {
  catalog: Catalog;
  examIds: Set<string>;
  subjectsById: Map<string, CatalogSubject>;
  // Which subject each topic belongs to.
  subjectIdByTopicId: Map<string, string>;
};

export type { PoolQuestion };

const catalogCache = createTtlCache<CatalogIndex>(CATALOG_TTL_MS, 1);
const poolCache = createTtlCache<PoolQuestion[]>(POOL_TTL_MS, 150);

// The Daily is the same for everyone: today's quiz and its questions.
export const dailyQuizCache = createTtlCache<DailyQuiz>(5 * 60 * 1000, 2);
export const dailyQuestionsCache = createTtlCache<DailyQuestionRow[]>(5 * 60 * 1000, 2);

async function loadCatalogIndex(): Promise<CatalogIndex> {
  const [exams, subjects, counts] = await Promise.all([
    prisma.exam.findMany({
      where: { isActive: true },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      select: { id: true, slug: true, name: true, description: true },
    }),
    prisma.subject.findMany({
      where: { isActive: true },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      select: {
        id: true,
        slug: true,
        name: true,
        topics: {
          orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
          select: { id: true, slug: true, name: true },
        },
      },
    }),
    prisma.question.groupBy({
      by: ['examId', 'subjectId', 'topicId'],
      where: { status: QuestionStatus.PUBLISHED },
      _count: { _all: true },
    }),
  ]);

  const availability = counts.map((row) => ({
    examId: row.examId,
    subjectId: row.subjectId,
    topicId: row.topicId,
    questionCount: row._count._all,
  }));

  return {
    catalog: { exams, subjects, availability },
    examIds: new Set(exams.map((exam) => exam.id)),
    subjectsById: new Map(subjects.map((subject) => [subject.id, subject])),
    subjectIdByTopicId: new Map(
      subjects.flatMap((subject) => subject.topics.map((topic) => [topic.id, subject.id] as const)),
    ),
  };
}

export function getCatalogIndex() {
  return catalogCache.get('catalog', loadCatalogIndex);
}

/** Two questions with the same wording, however they are spaced or capitalised, share a key. */
export function wordingKey(text: string) {
  return text.trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * Keeps the first question for each wording. The same words about a different
 * picture ("The part labelled I is the") are a different question.
 */
export function dropTwins<T extends { text: string; imageUrl?: string | null }>(rows: T[], wording = wordingKey) {
  const seen = new Set<string>();
  return rows.filter((row) => {
    const key = `${wording(row.text)}|${row.imageUrl ?? ''}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Ids (and topics) of every published question for an exam/subject. Picking a
 * random sample from this in memory is far cheaper than `ORDER BY random()`
 * against the question table on every quiz start.
 *
 * The bank holds one copy of a question per exam it suits (JAMB, WAEC, NECO...).
 * With no exam chosen those copies would all be in the pool and the same
 * question could come up two or three times in one quiz, so only one copy of
 * each wording is kept. Ordering by id keeps the surviving copy the same
 * between loads, which the "avoid recently seen questions" check relies on.
 */
export function getQuestionPool(examId: string | null, subjectId: string): Promise<PoolQuestion[]> {
  return poolCache.get(`${examId ?? 'any'}:${subjectId}`, async () => {
    const rows = await prisma.question.findMany({
      where: {
        subjectId,
        status: QuestionStatus.PUBLISHED,
        ...(examId ? { examId } : {}),
      },
      orderBy: { id: 'asc' },
      select: { id: true, topicId: true, text: true, imageUrl: true, topic: { select: { slug: true } } },
      take: MAX_POOL_SIZE,
    });
    const slug = (await getCatalogIndex()).subjectsById.get(subjectId)?.slug;
    return dropTwins(rows, slug === LITERATURE_SLUG ? literatureWording : wordingKey).map(({ id, topicId, text, imageUrl, topic }) => ({
      id,
      topicId,
      hasPicture: Boolean(imageUrl),
      ...(slug === UTME_ENGLISH_SLUG ? englishPart(topic.slug, text) : {}),
      ...(slug === LITERATURE_SLUG ? { source: literatureSource(text) } : {}),
    }));
  });
}

const QUESTION_FIELDS = {
  id: true,
  status: true,
  topicId: true,
  year: true,
  text: true,
  imageUrl: true,
  options: true,
  correctOptionId: true,
  explanation: true,
} as const;
export type QuestionRow = Prisma.QuestionGetPayload<{ select: typeof QUESTION_FIELDS }>;

const QUESTION_TTL_MS = 5 * 60 * 1000;
// About 3 MB in all.
const MAX_QUESTIONS = 2_000;
const questionRows = new Map<string, { row: QuestionRow; expiresAt: number }>();
let questionGeneration = 0;

/**
 * Questions by id, in any order; ids that no longer exist are left out. Each is
 * kept for a few minutes, so a class doing the same set reads it once. Editing
 * a question in the admin clears them all.
 */
export async function getQuestionRows(ids: string[]): Promise<QuestionRow[]> {
  const now = Date.now();
  const found = new Map<string, QuestionRow>();
  for (const id of ids) {
    const kept = questionRows.get(id);
    if (kept && kept.expiresAt > now) found.set(id, kept.row);
  }

  const missing = ids.filter((id) => !found.has(id));
  if (missing.length > 0) {
    const startedIn = questionGeneration;
    const rows = await prisma.question.findMany({ where: { id: { in: missing } }, select: QUESTION_FIELDS });
    for (const row of rows) {
      found.set(row.id, row);
      // An edit made while these were being read must not be undone.
      if (startedIn !== questionGeneration) continue;
      questionRows.delete(row.id);
      questionRows.set(row.id, { row, expiresAt: now + QUESTION_TTL_MS });
    }
    for (const id of questionRows.keys()) {
      if (questionRows.size <= MAX_QUESTIONS) break;
      questionRows.delete(id);
    }
  }
  return [...found.values()];
}

export function invalidateQuizCaches() {
  catalogCache.clear();
  poolCache.clear();
  dailyQuizCache.clear();
  dailyQuestionsCache.clear();
  questionGeneration += 1;
  questionRows.clear();
}
