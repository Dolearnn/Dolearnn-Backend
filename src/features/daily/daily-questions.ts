import { QuestionStatus } from '@prisma/client';
import { z } from 'zod';
import { AppError } from '../../lib/http';
import { prisma } from '../../lib/prisma';

/*
 * What each Daily is made of: questions from the main bank, for one exam and
 * the subjects an admin chose. New questions come first; once every one has
 * been used, the ones used longest ago come back, so it can never run out.
 */
export const DAILY_TOTAL = 10;

// Everyone sits Use of English, and Maths is the most common subject after it.
const DEFAULTS = { examSlug: 'jamb', subjects: [{ slug: 'use-of-english', count: 6 }, { slug: 'mathematics', count: 4 }] };

// Subjects with working out to do get longer.
const WORKING_OUT = new Set(['mathematics', 'further-mathematics', 'physics', 'chemistry', 'financial-accounting']);
const SECONDS = { workingOut: 60, other: 30 };

// Read against a clock on a phone, so nothing long.
const MAX_TEXT = 300;
const MAX_OPTION = 120;
const OPTIONS = 4;
// About a passage or a set book the player does not have in front of them.
const NEEDS_READING = ['comprehension', 'prescribed-text'];
// The same, from the wording; also a picture, or a table too wide for a phone.
const NEEDS_MORE =
  /\bpassages?\b|\b(diagram|figure|table|graph|chart|map)s? (above|below|shown)\b|\b(in|from|use|using|study|consider) the (diagram|figure|chart|map)\b|\b(above|following) (diagram|figure|graph|chart|map)\b|\b(the|this) (novel|extract|excerpt|poem)\b|\S \| \S|\\begin\{(array|tabular)\}/i;

export type DailyPlan = { examSlug: string; subjects: Array<{ slug: string; count: number }> };

export const dailyPlanSchema = z
  .object({
    examSlug: z.string().trim().min(1).max(60),
    subjects: z.array(z.object({ slug: z.string().trim().min(1).max(60), count: z.number().int().min(1).max(DAILY_TOTAL) })).min(1),
  })
  .refine((plan) => new Set(plan.subjects.map((row) => row.slug)).size === plan.subjects.length, { message: 'Choose each subject once.' })
  .refine((plan) => plan.subjects.reduce((sum, row) => sum + row.count, 0) === DAILY_TOTAL, {
    message: `The questions must add up to ${DAILY_TOTAL}.`,
  });

export async function getDailyPlan(): Promise<DailyPlan> {
  const row = await prisma.dailySettings.findUnique({ where: { id: 'default' } });
  const saved = dailyPlanSchema.safeParse(row);
  return saved.success ? saved.data : DEFAULTS;
}

// Codes left in from the source, such as "70&ordm;", which show as they are.
const LEFTOVER_CODE = /&#?\w+;/;

type Candidate = { id: string; topicId: string; year: number | null; text: string; options: unknown };

/** Whether a question makes sense on its own, on one phone screen. */
export function suitsDaily({ text, options }: Pick<Candidate, 'text' | 'options'>) {
  const list = options as Array<{ text: string }>;
  return (
    text.length <= MAX_TEXT &&
    !NEEDS_MORE.test(text) &&
    !LEFTOVER_CODE.test(text) &&
    Array.isArray(list) &&
    list.length === OPTIONS &&
    list.every((option) => option.text.trim() !== '' && option.text.length <= MAX_OPTION && !LEFTOVER_CODE.test(option.text))
  );
}

export async function suitableQuestions(examSlug: string, subjectSlug: string): Promise<Candidate[]> {
  const rows = await prisma.question.findMany({
    where: {
      status: QuestionStatus.PUBLISHED,
      imageUrl: null,
      explanation: { not: null },
      topic: { slug: { notIn: NEEDS_READING } },
      exam: { slug: examSlug, isActive: true },
      subject: { slug: subjectSlug, isActive: true },
    },
    select: { id: true, topicId: true, year: true, text: true, options: true },
  });
  return rows.filter(suitsDaily);
}

export function shuffle<T>(items: T[]): T[] {
  const copy = items.slice();
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

const sameText = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, '');

/**
 * `count` questions out of `pool`: never-used ones first, then those used
 * longest ago. Among new ones, real past questions (they carry a year) lead, so
 * the Daily is at exam level. From different topics while there are enough. `taken` holds the
 * wording already in the quiz, because the bank can hold a question twice.
 */
export function choose(pool: Candidate[], count: number, lastUsed: Map<string, string>, taken: Set<string>) {
  const order = shuffle(pool).sort(
    (a, b) =>
      (lastUsed.get(a.id) ?? '').localeCompare(lastUsed.get(b.id) ?? '') || Number(b.year !== null) - Number(a.year !== null),
  );
  const picked: Candidate[] = [];
  const topics = new Set<string>();
  const add = (row: Candidate) => {
    picked.push(row);
    topics.add(row.topicId);
    taken.add(sameText(row.text));
  };
  const [best] = order;
  for (const row of order) {
    if (picked.length === count) break;
    // Another topic, unless that means a used question or one that is not a past question.
    const asGood = lastUsed.get(row.id) === lastUsed.get(best.id) && (row.year === null) === (best.year === null);
    if (asGood && !topics.has(row.topicId) && !taken.has(sameText(row.text))) add(row);
  }
  for (const row of order) {
    if (picked.length === count) break;
    if (!picked.includes(row) && !taken.has(sameText(row.text))) add(row);
  }
  return picked.map((row) => row.id);
}

/** The questions for a new day, in the order they are asked. */
export async function pickQuestions(plan: DailyPlan) {
  const past = await prisma.dailyQuiz.findMany({ orderBy: { day: 'asc' }, select: { day: true, questionIds: true } });
  const lastUsed = new Map(past.flatMap((quiz) => quiz.questionIds.map((id) => [id, quiz.day] as const)));

  const taken = new Set<string>();
  const picked: string[] = [];
  const pools: Candidate[][] = [];
  for (const { slug, count } of plan.subjects) {
    const pool = await suitableQuestions(plan.examSlug, slug);
    pools.push(pool);
    picked.push(...choose(pool, count, lastUsed, taken));
  }
  // A subject came up short (its questions were hidden, say): the others fill in.
  const missing = DAILY_TOTAL - picked.length;
  if (missing > 0) picked.push(...choose(pools.flat(), missing, lastUsed, taken));
  return shuffle(picked);
}

export type DailyQuestionRow = {
  id: string;
  // Where it lives: quizzes from before December 2026 used a separate pool.
  source: 'bank' | 'daily';
  subject: string;
  seconds: number;
  text: string;
  options: Array<{ id: string; text: string }>;
  correctOptionId: string;
  explanation: string | null;
};

const OLD_CATEGORIES: Record<string, { subject: string; seconds: number }> = {
  english: { subject: 'English', seconds: 20 },
  maths: { subject: 'Maths', seconds: 40 },
  history: { subject: 'History', seconds: 20 },
};

/** The questions of a quiz, in order. One that has been deleted since is left out. */
export async function loadDailyQuestions(ids: string[]): Promise<DailyQuestionRow[]> {
  const shared = { id: true, text: true, options: true, correctOptionId: true, explanation: true } as const;
  const bank = await prisma.question.findMany({
    where: { id: { in: ids } },
    select: { ...shared, subject: { select: { slug: true, name: true } } },
  });
  const rows = new Map<string, DailyQuestionRow>(
    bank.map(({ subject, options, ...row }) => [
      row.id,
      {
        ...row,
        source: 'bank',
        subject: subject.name,
        seconds: WORKING_OUT.has(subject.slug) ? SECONDS.workingOut : SECONDS.other,
        options: options as DailyQuestionRow['options'],
      },
    ]),
  );
  if (rows.size < ids.length) {
    const old = await prisma.dailyQuestion.findMany({ where: { id: { in: ids } }, select: { ...shared, category: true } });
    for (const { category, options, ...row } of old) {
      rows.set(row.id, { ...row, source: 'daily', ...OLD_CATEGORIES[category], options: options as DailyQuestionRow['options'] });
    }
  }
  return ids.flatMap((id) => (rows.has(id) ? [rows.get(id)!] : []));
}

/** The exams and subjects to choose from, with how many questions suit the Daily. */
export async function dailyChoices() {
  const [exams, subjects, rows] = await Promise.all([
    prisma.exam.findMany({ where: { isActive: true }, orderBy: { sortOrder: 'asc' }, select: { id: true, slug: true, name: true } }),
    prisma.subject.findMany({ where: { isActive: true }, orderBy: { sortOrder: 'asc' }, select: { id: true, slug: true, name: true } }),
    // The wording is checked when a quiz is made. Reading every question here would be slow.
    prisma.question.groupBy({
      by: ['examId', 'subjectId'],
      where: { status: QuestionStatus.PUBLISHED, imageUrl: null, explanation: { not: null } },
      _count: { _all: true },
    }),
  ]);
  const count = new Map(rows.map((row) => [`${row.examId} ${row.subjectId}`, row._count._all]));
  return exams
    .map((exam) => ({
      slug: exam.slug,
      name: exam.name,
      subjects: subjects
        .map((subject) => ({ slug: subject.slug, name: subject.name, questions: count.get(`${exam.id} ${subject.id}`) ?? 0 }))
        .filter((subject) => subject.questions >= DAILY_TOTAL),
    }))
    .filter((exam) => exam.subjects.length > 0);
}

/** Saves what the next quizzes are made of. Today's is already made and stays. */
export async function saveDailyPlan(plan: DailyPlan) {
  for (const { slug, count } of plan.subjects) {
    const ready = (await suitableQuestions(plan.examSlug, slug)).length;
    if (ready < count) {
      const subject = await prisma.subject.findUnique({ where: { slug }, select: { name: true } });
      throw new AppError(400, `${subject?.name ?? 'That subject'} has only ${ready} questions that suit the Daily for this exam.`);
    }
  }
  const data = { examSlug: plan.examSlug, subjects: plan.subjects };
  await prisma.dailySettings.upsert({ where: { id: 'default' }, create: { id: 'default', ...data }, update: data });
  return plan;
}
