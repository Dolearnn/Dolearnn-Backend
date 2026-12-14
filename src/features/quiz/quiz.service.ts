import {
  CurrentLevel,
  Prisma,
  QuestionStatus,
  QuizAttemptStatus,
  QuizMode,
  Role,
} from '@prisma/client';
import { AppError } from '../../lib/http';
import { assertCanStartQuiz } from '../billing/billing.service';
import { prisma } from '../../lib/prisma';
import {
  getCatalogIndex,
  getQuestionPool,
  getQuestionRows,
  wordingKey,
  type PoolQuestion,
} from './quiz.cache';
import { buildExamPlan, type ExamPlanTopic } from './quiz-exam-plan';
import {
  subjectList,
  UTME_ENGLISH_QUESTIONS,
  UTME_ENGLISH_SLUG,
  UTME_SECONDS,
  UTME_SUBJECT_QUESTIONS,
  type ListAttemptsQuery,
  type ProgressQuery,
  type StartAttemptInput,
  type SubmitAttemptInput,
  type WeakTopicsQuery,
} from './quiz.schemas';
import { LITERATURE_SLUG } from './utme-literature';
import { pickEnglishPaper, pickLiteraturePaper, pickSubjectPaper, shuffle } from './utme-paper';

type QuizUser = { id: string; role: Role };

type QuestionOption = { id: string; text: string };

export type TopicBreakdown = {
  topicId: string;
  // Stored since mixed-subject exams; older attempts are looked up in the catalog.
  subjectId?: string;
  name: string;
  attempted: number;
  correct: number;
};

// A mock exam gives one minute per question.
const MOCK_SECONDS_PER_QUESTION = 60;
// Submissions arriving just after the timer still count (slow networks).
const SUBMIT_GRACE_MS = 30_000;
// In-progress attempts older than this are abandoned.
const STALE_ATTEMPT_MS = 12 * 60 * 60 * 1000;
// How many recent attempts to look at so a retake prefers unseen questions.
const RECENT_ATTEMPTS_FOR_VARIETY = 3;
// A full paper looks further back, so many mocks in a row still bring new questions.
const RECENT_ATTEMPTS_FOR_UTME = 30;
// How many recent attempts "Fix my mistakes" looks through.
const MISTAKE_ATTEMPTS_LOOKED_AT = 30;
// A topic needs this many answered questions before we call it weak.
export const MIN_TOPIC_SAMPLE = 3;
const WEAK_TOPIC_BELOW_PERCENT = 60;
// A retake asks about as many questions as the original did on the same topics.
const RETAKE_MIN_QUESTIONS = 5;
const RETAKE_MAX_QUESTIONS = 20;
const SUGGEST_TUTORING_BELOW_PERCENT = 75;
// A quiz handed in with fewer than this share of its questions answered is
// marked Incomplete instead of being graded.
const INCOMPLETE_BELOW_SHARE = 0.1;
// A question the learner was served in this many days before a quiz is not
// new to them, so getting it right is not proof of improvement.
const SEEN_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
// "vs last time" needs at least this many new questions to mean anything.
const MIN_FRESH_QUESTIONS = 3;
// "Start exam" may restart the clock only this soon after the paper was made.
const BEGIN_WINDOW_MS = 30 * 60 * 1000;
// Progress looks at this many of a learner's most recent submitted attempts.
const PROGRESS_ATTEMPT_LIMIT = 200;
// A topic needs this many answered questions in both the first and the latest
// attempt before a before/after change is shown; fewer is just noise.
const MIN_TOPIC_COMPARE_SAMPLE = 2;
// A topic moving by at least this many points counts as improved or declined.
const TOPIC_CHANGE_POINTS = 10;
// How many recent scores to return per subject for the trend line.
const PROGRESS_TREND_POINTS = 10;

export function pickQuestionIds(pool: PoolQuestion[], count: number, seen: Set<string>) {
  const fresh = shuffle(pool.filter((question) => !seen.has(question.id)));
  const picked = fresh.slice(0, count);

  if (picked.length < count) {
    const repeats = shuffle(pool.filter((question) => seen.has(question.id)));
    picked.push(...repeats.slice(0, count - picked.length));
  }

  return shuffle(picked).map((question) => question.id);
}

function percent(correct: number, total: number) {
  return total === 0 ? 0 : Math.round((correct / total) * 100);
}

function levelForScore(scorePercent: number): CurrentLevel {
  if (scorePercent < 40) return CurrentLevel.STRUGGLING;
  if (scorePercent < 70) return CurrentLevel.AVERAGE;
  return CurrentLevel.ABOVE_AVERAGE;
}

export async function assertOwnsStudent(user: QuizUser, studentId: string) {
  if (user.role !== Role.PARENT) {
    throw new AppError(403, 'This account cannot take a quiz for that learner');
  }

  const student = await prisma.student.findFirst({
    where: { id: studentId, parent: { userId: user.id } },
    select: { id: true },
  });

  if (!student) {
    throw new AppError(404, 'Student not found');
  }

  return student.id;
}

// ---------------------------------------------------------------------------
// Questions as sent to the browser
// ---------------------------------------------------------------------------

export async function loadQuestionsInOrder(ids: string[], onlyPublished: boolean) {
  const rows = await getQuestionRows(ids);
  const byId = new Map(
    rows.filter((row) => !onlyPublished || row.status === QuestionStatus.PUBLISHED).map((row) => [row.id, row]),
  );
  return ids.flatMap((id) => {
    const row = byId.get(id);
    return row ? [row] : [];
  });
}

// The correct answer and explanation must never reach the browser while an
// attempt is in progress.
export function playableQuestion(row: {
  id: string;
  topicId: string;
  year?: number | null;
  text: string;
  imageUrl: string | null;
  options: Prisma.JsonValue;
}) {
  return {
    id: row.id,
    topicId: row.topicId,
    // Set on real past questions only ("JAMB 2019"); null on our own questions.
    year: row.year ?? null,
    text: row.text,
    imageUrl: row.imageUrl,
    options: row.options as QuestionOption[],
  };
}

export type AttemptRow = Prisma.QuizAttemptGetPayload<{
  include: { subject: { select: { id: true; name: true } } };
}>;

export type AttemptSubject = { id: string; name: string };

/** The subjects an attempt covers, in order. One entry unless it is a mixed exam. */
export async function attemptSubjects(attempt: {
  subject: AttemptSubject;
  subjectIds: string[];
}): Promise<AttemptSubject[]> {
  if (attempt.subjectIds.length <= 1) return [attempt.subject];
  const index = await getCatalogIndex();
  return attempt.subjectIds.map((id) => ({
    id,
    name: index.subjectsById.get(id)?.name ?? 'Subject',
  }));
}

/** "Mathematics", or "English + Physics + Chemistry" for a mixed exam. */
export function subjectLabel(subjects: AttemptSubject[]) {
  return subjects.map((subject) => subject.name).join(' + ');
}

/** Earlier attempts comparable with this one: same subject, or the same mix of subjects. */
export function sameSubjectsWhere(attempt: { subjectId: string; subjectIds: string[] }) {
  return attempt.subjectIds.length > 1
    ? { subjectIds: { equals: attempt.subjectIds }, isReview: false }
    : { subjectId: attempt.subjectId, subjectIds: { isEmpty: true }, isReview: false };
}

function topicSubjectId(topic: TopicBreakdown, subjectIdByTopicId: Map<string, string>) {
  return topic.subjectId ?? subjectIdByTopicId.get(topic.topicId) ?? null;
}

export function attemptSummary(attempt: AttemptRow, subjects: AttemptSubject[] = [attempt.subject]) {
  const mixed = subjects.length > 1;
  return {
    id: attempt.id,
    mode: attempt.mode,
    status: attempt.status,
    // For a mixed exam the name lists every subject, so headings read naturally.
    subject: mixed ? { id: attempt.subject.id, name: subjectLabel(subjects) } : attempt.subject,
    subjects,
    examId: attempt.examId,
    studentId: attempt.studentId,
    totalQuestions: attempt.totalQuestions,
    timeLimitSecs: attempt.timeLimitSecs,
    startedAt: attempt.startedAt,
    begunAt: attempt.begunAt,
    expiresAt: attempt.expiresAt,
    submittedAt: attempt.submittedAt,
    retakeOfAttemptId: attempt.retakeOfAttemptId,
  };
}

/** True when so little was answered that grading it would say nothing about the learner. */
export function isIncomplete(answered: number, total: number) {
  return total > 0 && answered < total * INCOMPLETE_BELOW_SHARE;
}

/** Two attempts are comparable only when they cover the same picked topics. */
export function sameTopics(a: string[], b: string[]) {
  return a.length === b.length && [...a].sort().join('|') === [...b].sort().join('|');
}

/**
 * The questions in this attempt the learner had not been served in the two
 * weeks before it, by wording, so another exam's copy of a question counts as
 * seen too.
 */
async function freshQuestionIds(
  attempt: Pick<AttemptRow, 'id' | 'userId' | 'studentId' | 'startedAt' | 'questionIds'>,
  questions: { id: string; text: string }[],
) {
  const earlier = await prisma.quizAttempt.findMany({
    where: {
      userId: attempt.userId,
      studentId: attempt.studentId,
      id: { not: attempt.id },
      startedAt: { lt: attempt.startedAt, gte: new Date(attempt.startedAt.getTime() - SEEN_WINDOW_MS) },
    },
    select: { questionIds: true },
  });
  const seenIds = new Set(earlier.flatMap((row) => row.questionIds));
  if (seenIds.size === 0) return new Set(questions.map((question) => question.id));

  const seenTwins = await prisma.question.findMany({
    where: { id: { in: [...seenIds] }, text: { in: questions.map((question) => question.text) } },
    select: { text: true },
  });
  const seenWording = new Set(seenTwins.map((row) => wordingKey(row.text)));
  return new Set(
    questions
      .filter((question) => !seenIds.has(question.id) && !seenWording.has(wordingKey(question.text)))
      .map((question) => question.id),
  );
}

function tutoringSuggestion(
  attempt: Pick<AttemptRow, 'subject' | 'studentId'>,
  breakdown: TopicBreakdown[],
  scorePercent: number,
  subjects: AttemptSubject[],
) {
  const weakTopics = breakdown
    .filter((topic) => topic.attempted >= 2)
    .map((topic) => ({
      topicId: topic.topicId,
      subjectId: topic.subjectId ?? attempt.subject.id,
      name: topic.name,
      accuracyPercent: percent(topic.correct, topic.attempted),
    }))
    .filter((topic) => topic.accuracyPercent < WEAK_TOPIC_BELOW_PERCENT)
    .sort((a, b) => a.accuracyPercent - b.accuracyPercent)
    .slice(0, 5);

  if (weakTopics.length === 0 || scorePercent >= SUGGEST_TUTORING_BELOW_PERCENT) {
    return null;
  }

  // A tutor request is for one subject: in a mixed exam, the one with the weakest topic.
  const focusSubject =
    subjects.find((subject) => subject.id === weakTopics[0].subjectId) ?? attempt.subject;
  const focusTopics = weakTopics.filter((topic) => topic.subjectId === focusSubject.id);

  // Shaped like the intake form so the UI can pre-fill a tutoring request.
  return {
    weakTopics: weakTopics.map((topic) => ({
      topicId: topic.topicId,
      name: topic.name,
      accuracyPercent: topic.accuracyPercent,
    })),
    prefill: {
      studentId: attempt.studentId,
      subject: focusSubject.name,
      specificTopics: (focusTopics.length ? focusTopics : weakTopics).map((topic) => topic.name).join(', '),
      currentLevel: levelForScore(scorePercent),
    },
  };
}

// The learner's previous attempt of the same kind, so the result can say
// whether they improved. Like is compared with like: the same subject(s), exam,
// mode and picked topics, so a one-topic drill is never set against a mixed
// diagnostic. Only questions that were new to the learner count towards this
// attempt's side, because a question seen last week proves memory, not progress.
async function previousAttemptComparison(
  attempt: AttemptRow,
  questions: { id: string; correctOptionId: string }[],
  fresh: Set<string>,
) {
  if (!attempt.submittedAt || attempt.isReview) return null;

  const counted = questions.filter((question) => fresh.has(question.id));
  if (counted.length < Math.min(MIN_FRESH_QUESTIONS, questions.length)) return null;

  const previous = await prisma.quizAttempt.findFirst({
    where: {
      userId: attempt.userId,
      studentId: attempt.studentId,
      ...sameSubjectsWhere(attempt),
      examId: attempt.examId,
      mode: attempt.mode,
      isUtme: attempt.isUtme,
      topicIds: { equals: attempt.topicIds },
      status: QuizAttemptStatus.SUBMITTED,
      scorePercent: { not: null },
      submittedAt: { lt: attempt.submittedAt },
    },
    orderBy: { submittedAt: 'desc' },
    select: { scorePercent: true, submittedAt: true },
  });

  if (!previous || previous.scorePercent === null) return null;

  const answers = (attempt.answers ?? {}) as Record<string, string>;
  const freshScorePercent = percent(
    counted.filter((question) => answers[question.id] === question.correctOptionId).length,
    counted.length,
  );

  return {
    previousScorePercent: previous.scorePercent,
    previousSubmittedAt: previous.submittedAt,
    changePoints: freshScorePercent - previous.scorePercent,
    // How many of this quiz's questions were new, and the score on just those.
    freshQuestions: counted.length,
    freshScorePercent,
    repeatedQuestions: questions.length - counted.length,
  };
}

// Before vs after for a retake: each topic the retake covered, scored in the
// original attempt and in the retake. Totals use only those topics, so the
// comparison is like for like, and the retake side counts only questions that
// were new to the learner. A topic with no new questions is left out.
async function retakeComparison(
  attempt: AttemptRow,
  questions: { id: string; topicId: string; correctOptionId: string }[],
  fresh: Set<string>,
  topicNames: Map<string, string>,
) {
  if (!attempt.retakeOfAttemptId) return null;

  const original = await prisma.quizAttempt.findFirst({
    where: { id: attempt.retakeOfAttemptId, userId: attempt.userId },
    select: { id: true, submittedAt: true, topicBreakdown: true },
  });
  if (!original) return null;

  const answers = (attempt.answers ?? {}) as Record<string, string>;
  const after = new Map<string, { attempted: number; correct: number }>();
  for (const question of questions) {
    if (!fresh.has(question.id)) continue;
    const entry = after.get(question.topicId) ?? { attempted: 0, correct: 0 };
    entry.attempted += 1;
    if (answers[question.id] === question.correctOptionId) entry.correct += 1;
    after.set(question.topicId, entry);
  }

  const before = new Map(
    ((original.topicBreakdown ?? []) as TopicBreakdown[]).map((topic) => [topic.topicId, topic]),
  );
  const covered = [...after.keys()].filter((topicId) => before.has(topicId));
  if (covered.length === 0) return null;

  const topics = covered.map((topicId) => {
    const was = before.get(topicId)!;
    const now = after.get(topicId)!;
    return {
      topicId,
      name: topicNames.get(topicId) ?? was.name,
      beforePercent: percent(was.correct, was.attempted),
      afterPercent: percent(now.correct, now.attempted),
    };
  });

  const total = (key: 'correct' | 'attempted', side: Map<string, { attempted: number; correct: number }>) =>
    covered.reduce((sum, topicId) => sum + side.get(topicId)![key], 0);
  const beforePercent = percent(total('correct', before), total('attempted', before));
  const afterPercent = percent(total('correct', after), total('attempted', after));

  return {
    originalAttemptId: original.id,
    originalSubmittedAt: original.submittedAt,
    beforePercent,
    afterPercent,
    changePoints: afterPercent - beforePercent,
    topics,
  };
}

async function submittedAttemptView(attempt: AttemptRow) {
  const answers = (attempt.answers ?? {}) as Record<string, string>;
  const index = await getCatalogIndex();
  const breakdown = ((attempt.topicBreakdown ?? []) as TopicBreakdown[]).map((topic) => ({
    ...topic,
    subjectId: topicSubjectId(topic, index.subjectIdByTopicId) ?? attempt.subjectId,
  }));
  const scorePercent = attempt.scorePercent ?? 0;
  const [questions, subjects] = await Promise.all([
    loadQuestionsInOrder(attempt.questionIds, false),
    attemptSubjects(attempt),
  ]);
  // Reviews and the Daily are never compared, so they skip the look-back.
  const compared = !attempt.isReview && !attempt.isDaily;
  const fresh = compared ? await freshQuestionIds(attempt, questions) : new Set<string>();
  const [comparison, retake] = await Promise.all([
    compared ? previousAttemptComparison(attempt, questions, fresh) : null,
    compared
      ? retakeComparison(attempt, questions, fresh, new Map(breakdown.map((topic) => [topic.topicId, topic.name])))
      : null,
  ]);

  return {
    attempt: attemptSummary(attempt, subjects),
    result: {
      scorePercent,
      correctCount: attempt.correctCount ?? 0,
      totalQuestions: attempt.totalQuestions,
      timedOut: attempt.timedOut,
      topics: breakdown.map((topic) => ({
        ...topic,
        accuracyPercent: percent(topic.correct, topic.attempted),
      })),
      tutoring: tutoringSuggestion(attempt, breakdown, scorePercent, subjects),
      // Score per subject, for a mixed exam.
      subjects:
        subjects.length > 1
          ? subjects.map((subject) => {
              const topics = breakdown.filter((topic) => topic.subjectId === subject.id);
              const attempted = topics.reduce((sum, topic) => sum + topic.attempted, 0);
              const correct = topics.reduce((sum, topic) => sum + topic.correct, 0);
              return { ...subject, attempted, correct, scorePercent: percent(correct, attempted) };
            })
          : null,
      comparison,
      retake,
    },
    review: questions.map((question) => {
      const yourAnswer = answers[question.id] ?? null;
      return {
        ...playableQuestion(question),
        correctOptionId: question.correctOptionId,
        explanation: question.explanation,
        yourAnswer,
        isCorrect: yourAnswer === question.correctOptionId,
      };
    }),
  };
}

// What the learner sees for a quiz handed in with almost nothing answered:
// no score and no review, just what happened and a way to start again.
async function incompleteAttemptView(attempt: AttemptRow) {
  const answers = (attempt.answers ?? {}) as Record<string, string>;
  return {
    attempt: attemptSummary(attempt, await attemptSubjects(attempt)),
    incomplete: {
      answered: Object.keys(answers).length,
      totalQuestions: attempt.totalQuestions,
      topicIds: attempt.topicIds,
      isUtme: attempt.isUtme,
    },
  };
}

// ---------------------------------------------------------------------------
// Public catalog
// ---------------------------------------------------------------------------

export async function getCatalog() {
  const { catalog } = await getCatalogIndex();
  return catalog;
}

// ---------------------------------------------------------------------------
// Attempts
// ---------------------------------------------------------------------------

// Turns a retake request into a normal start request: same learner, subject and
// exam as the original, limited to the topics it found weak (all of its topics
// when none were weak), with about as many questions as the original asked on
// them. Questions from the original are avoided when the pool allows.
async function retakePlan(user: QuizUser, input: StartAttemptInput) {
  const original = await findOwnAttempt(user.id, input.retakeOfAttemptId!);
  if (original.status !== QuizAttemptStatus.SUBMITTED) {
    throw new AppError(409, 'Finish this quiz before retaking it');
  }

  const breakdown = (original.topicBreakdown ?? []) as TopicBreakdown[];
  const weak = breakdown.filter(
    (topic) => percent(topic.correct, topic.attempted) < WEAK_TOPIC_BELOW_PERCENT,
  );
  const targets = weak.length > 0 ? weak : breakdown;
  if (targets.length === 0) {
    throw new AppError(409, 'This quiz has no topics to retake');
  }
  const asked = targets.reduce((sum, topic) => sum + topic.attempted, 0);

  return {
    input: {
      ...input,
      subjectId: original.subjectId,
      subjectIds: original.subjectIds.length > 1 ? original.subjectIds : undefined,
      examId: original.examId ?? undefined,
      studentId: original.studentId ?? undefined,
      topicIds: targets.map((topic) => topic.topicId),
      count: Math.min(Math.max(asked, RETAKE_MIN_QUESTIONS), RETAKE_MAX_QUESTIONS),
      mode: QuizMode.PRACTICE,
    },
    originalId: original.id,
    avoid: original.questionIds,
  };
}

// ---------------------------------------------------------------------------
// Fix my mistakes
// ---------------------------------------------------------------------------

// Nigeria is UTC+1 all year.
export function lagosDay(date: Date) {
  return new Date(date.getTime() + 60 * 60 * 1000).toISOString().slice(0, 10);
}

/**
 * Questions whose latest answer was wrong. They come back from the next day
 * (a gap helps the right answer stick, and gives a reason to return):
 * `due` can be retried now, oldest first; `tomorrow` were missed today.
 */
export async function collectMistakes(userId: string, studentId: string | null) {
  const attempts = await prisma.quizAttempt.findMany({
    where: {
      userId,
      studentId,
      status: QuizAttemptStatus.SUBMITTED,
      submittedAt: { not: null },
    },
    orderBy: { submittedAt: 'desc' },
    take: MISTAKE_ATTEMPTS_LOOKED_AT,
    select: { questionIds: true, answers: true, submittedAt: true },
  });

  // Newest first, so the first answer seen for a question is its latest.
  const latest = new Map<string, { chosen: string; at: Date }>();
  for (const attempt of attempts) {
    const answers = (attempt.answers ?? {}) as Record<string, string>;
    for (const questionId of attempt.questionIds) {
      const chosen = answers[questionId];
      if (chosen !== undefined && !latest.has(questionId)) {
        latest.set(questionId, { chosen, at: attempt.submittedAt! });
      }
    }
  }
  if (latest.size === 0) return { due: [], tomorrow: 0 };

  const questions = await prisma.question.findMany({
    where: { id: { in: [...latest.keys()] }, status: QuestionStatus.PUBLISHED },
    select: { id: true, subjectId: true, correctOptionId: true },
  });

  const today = lagosDay(new Date());
  const missed = questions
    .filter((question) => latest.get(question.id)!.chosen !== question.correctOptionId)
    .map((question) => ({
      id: question.id,
      subjectId: question.subjectId,
      at: latest.get(question.id)!.at,
    }));
  const due = missed
    .filter((question) => lagosDay(question.at) < today)
    .sort((a, b) => a.at.getTime() - b.at.getTime());

  return { due, tomorrow: missed.length - due.length };
}

async function startMistakesReview(user: QuizUser, input: StartAttemptInput) {
  const studentId = input.studentId ? await assertOwnsStudent(user, input.studentId) : null;
  const { due } = await collectMistakes(user.id, studentId);
  if (due.length === 0) {
    throw new AppError(404, 'You have no mistakes to fix right now. Well done.');
  }

  const chosen = due.slice(0, input.count);
  const subjectIds = [...new Set(chosen.map((question) => question.subjectId))];
  // Grouped by subject, so the quiz has the same subject sections as a mixed exam.
  const questions = await loadQuestionsInOrder(
    subjectIds.flatMap((subjectId) =>
      chosen.filter((question) => question.subjectId === subjectId).map((question) => question.id),
    ),
    true,
  );
  if (questions.length === 0) {
    throw new AppError(404, 'You have no mistakes to fix right now. Well done.');
  }

  const attempt = await prisma.quizAttempt.create({
    data: {
      userId: user.id,
      studentId,
      subjectId: subjectIds[0],
      subjectIds: subjectIds.length > 1 ? subjectIds : [],
      isReview: true,
      mode: QuizMode.PRACTICE,
      questionIds: questions.map((question) => question.id),
      totalQuestions: questions.length,
    },
    include: { subject: { select: { id: true, name: true } } },
  });

  return {
    attempt: attemptSummary(attempt, await attemptSubjects(attempt)),
    questions: questions.map(playableQuestion),
    savedAnswers: {} as Record<string, string>,
    shortened: null,
    resumed: false,
  };
}

/** The answers saved so far for an open attempt, limited to its own questions. */
function savedAnswersOf(attempt: { answers: unknown; questionIds: string[] }) {
  const stored = attempt.answers;
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return {};
  const served = new Set(attempt.questionIds);
  return Object.fromEntries(
    Object.entries(stored as Record<string, unknown>).filter(
      (entry): entry is [string, string] => served.has(entry[0]) && typeof entry[1] === 'string',
    ),
  );
}

/**
 * An unfinished quiz with exactly this choice of subjects, exam, topics, mode
 * and length, if the learner still has time on it. Starting "the same quiz
 * again" reopens it instead of creating another.
 */
async function findUnfinishedAttempt(
  user: QuizUser,
  choice: {
    studentId: string | null;
    examId: string | null;
    subjectIds: string[];
    topicIds: string[];
    mode: QuizMode;
    utme: boolean;
    count: number;
  },
) {
  const now = Date.now();
  const candidates = await prisma.quizAttempt.findMany({
    where: {
      userId: user.id,
      studentId: choice.studentId,
      status: QuizAttemptStatus.IN_PROGRESS,
      isReview: false,
      isDaily: false,
      arenaEntry: { is: null },
      retakeOfAttemptId: null,
      examId: choice.examId,
      subjectId: choice.subjectIds[0],
      mode: choice.mode,
      isUtme: choice.utme,
      startedAt: { gte: new Date(now - STALE_ATTEMPT_MS) },
    },
    orderBy: { startedAt: 'desc' },
    take: 5,
    include: { subject: { select: { id: true, name: true } } },
  });

  return (
    candidates.find((attempt) => {
      const sameSubjects =
        attempt.subjectIds.length === (choice.subjectIds.length > 1 ? choice.subjectIds.length : 0) &&
        attempt.subjectIds.every((id, i) => id === choice.subjectIds[i]);
      if (!sameSubjects || !sameTopics(attempt.topicIds, choice.topicIds)) return false;
      if (!choice.utme && attempt.totalQuestions !== choice.count) return false;
      if (attempt.timeLimitSecs === null) return true;
      // Timed: either the clock has not started and still can, or it is running
      // with at least a minute left.
      return attempt.begunAt === null
        ? now - attempt.startedAt.getTime() <= BEGIN_WINDOW_MS - 5 * 60 * 1000
        : attempt.expiresAt !== null && attempt.expiresAt.getTime() - now > 60_000;
    }) ?? null
  );
}

export async function startAttempt(user: QuizUser, requested: StartAttemptInput) {
  const utmeAsked = requested.utme === true && !requested.reviewMistakes;
  if (requested.reviewMistakes) {
    // Free accounts: a few quizzes a day and one full UTME paper a month.
    await assertCanStartQuiz(user, { utme: utmeAsked });
    return startMistakesReview(user, requested);
  }

  const retake = requested.retakeOfAttemptId ? await retakePlan(user, requested) : null;
  const input = retake?.input ?? requested;
  const index = await getCatalogIndex();
  const subjectIds = subjectList(input);
  const subjects = subjectIds.map((id) => index.subjectsById.get(id));

  if (subjectIds.length === 0 || subjects.some((subject) => !subject)) {
    throw new AppError(404, 'Subject not found');
  }

  if (input.examId && !index.examIds.has(input.examId)) {
    throw new AppError(404, 'Exam not found');
  }

  const utme = input.utme === true;
  if (utme && !subjects.some((subject) => subject!.slug === UTME_ENGLISH_SLUG)) {
    throw new AppError(400, 'A full UTME paper must include Use of English');
  }

  // Topics may come from any chosen subject. A subject with none picked keeps
  // all of its topics.
  const topicIds = new Set(input.topicIds ?? []);
  const subjectsWithPickedTopics = new Set<string>();
  for (const topicId of topicIds) {
    const owner = index.subjectIdByTopicId.get(topicId);
    if (!owner || !subjectIds.includes(owner)) {
      throw new AppError(400, 'One or more topics do not belong to the chosen subjects');
    }
    subjectsWithPickedTopics.add(owner);
  }

  const studentId = input.studentId
    ? await assertOwnsStudent(user, input.studentId)
    : null;

  // An unfinished quiz with the same choices is reopened, not duplicated. It
  // needs no free-plan check: it only uses a free quiz once it has an answer.
  if (!retake) {
    const unfinished = await findUnfinishedAttempt(user, {
      studentId,
      examId: input.examId ?? null,
      subjectIds,
      topicIds: [...topicIds].sort(),
      mode: utme ? QuizMode.MOCK : input.mode,
      utme,
      count: input.count,
    });
    if (unfinished) {
      const questions = await loadQuestionsInOrder(unfinished.questionIds, false);
      if (questions.length === unfinished.totalQuestions) {
        return {
          attempt: attemptSummary(unfinished, await attemptSubjects(unfinished)),
          questions: questions.map(playableQuestion),
          savedAnswers: savedAnswersOf(unfinished),
          shortened: null,
          resumed: true,
        };
      }
    }
  }

  await assertCanStartQuiz(user, { utme: utmeAsked });

  const pools = await Promise.all(
    subjectIds.map(async (subjectId) => {
      const pool = await getQuestionPool(input.examId ?? null, subjectId);
      return subjectsWithPickedTopics.has(subjectId)
        ? pool.filter((question) => topicIds.has(question.topicId))
        : pool;
    }),
  );

  const emptyAt = pools.findIndex((pool) => pool.length === 0);
  if (emptyAt !== -1) {
    throw new AppError(
      404,
      subjectIds.length > 1
        ? `No questions are available for ${subjects[emptyAt]!.name} in this selection yet`
        : 'No questions are available for this selection yet',
    );
  }

  const [, recentAttempts] = await Promise.all([
    prisma.quizAttempt.updateMany({
      where: {
        userId: user.id,
        status: QuizAttemptStatus.IN_PROGRESS,
        startedAt: { lt: new Date(Date.now() - STALE_ATTEMPT_MS) },
      },
      data: { status: QuizAttemptStatus.EXPIRED },
    }),
    prisma.quizAttempt.findMany({
      where: { userId: user.id, subjectId: { in: subjectIds }, studentId },
      orderBy: { startedAt: 'desc' },
      take: utme ? RECENT_ATTEMPTS_FOR_UTME : RECENT_ATTEMPTS_FOR_VARIETY,
      select: { questionIds: true },
    }),
  ]);

  const seen = new Set([
    ...recentAttempts.flatMap((attempt) => attempt.questionIds),
    ...(retake?.avoid ?? []),
  ]);
  // Share the questions evenly between subjects (a subject short of questions
  // passes its share on), then keep each subject together, like a real paper.
  const quotas = utme
    ? // A full UTME paper: fixed counts per subject, fewer if a pool is short.
      subjects.map((subject, i) =>
        Math.min(
          subject!.slug === UTME_ENGLISH_SLUG ? UTME_ENGLISH_QUESTIONS : UTME_SUBJECT_QUESTIONS,
          pools[i].length,
        ),
      )
    : shareQuestions(input.count, pools.map((pool) => pool.length));
  const questions = await loadQuestionsInOrder(
    pools.flatMap((pool, i) => {
      if (!utme) return pickQuestionIds(pool, quotas[i], seen);
      const { slug } = subjects[i]!;
      if (slug === UTME_ENGLISH_SLUG) return pickEnglishPaper(pool, quotas[i], seen);
      if (slug === LITERATURE_SLUG) return pickLiteraturePaper(pool, quotas[i], seen);
      return pickSubjectPaper(pool, quotas[i], seen);
    }),
    true,
  );

  // The pool can be a few minutes stale; a question unpublished in the meantime
  // is dropped rather than served.
  if (questions.length === 0) {
    throw new AppError(404, 'No questions are available for this selection yet');
  }

  const isMock = utme || input.mode === QuizMode.MOCK;
  const timeLimitSecs = utme
    ? UTME_SECONDS
    : isMock
      ? questions.length * MOCK_SECONDS_PER_QUESTION
      : null;
  const startedAt = new Date();

  const attempt = await prisma.quizAttempt.create({
    data: {
      userId: user.id,
      studentId,
      examId: input.examId ?? null,
      subjectId: subjectIds[0],
      subjectIds: subjectIds.length > 1 ? subjectIds : [],
      mode: isMock ? QuizMode.MOCK : input.mode,
      isUtme: utme,
      questionIds: questions.map((question) => question.id),
      topicIds: [...topicIds].sort(),
      totalQuestions: questions.length,
      timeLimitSecs,
      startedAt,
      expiresAt: timeLimitSecs ? new Date(startedAt.getTime() + timeLimitSecs * 1000) : null,
      retakeOfAttemptId: retake?.originalId ?? null,
    },
    include: { subject: { select: { id: true, name: true } } },
  });

  // Fewer questions than asked for: the learner is told, never padded with repeats.
  const asked = utme
    ? subjects.reduce(
        (sum, subject) =>
          sum + (subject!.slug === UTME_ENGLISH_SLUG ? UTME_ENGLISH_QUESTIONS : UTME_SUBJECT_QUESTIONS),
        0,
      )
    : input.count;

  return {
    attempt: attemptSummary(attempt, await attemptSubjects(attempt)),
    questions: questions.map(playableQuestion),
    savedAnswers: {} as Record<string, string>,
    shortened: questions.length < asked ? { requested: asked, available: questions.length } : null,
    resumed: false,
  };
}

/**
 * Saves the answers chosen so far, so a reload, a dead battery or another
 * device never loses work. The whole map is sent each time and added to what is
 * already here, so a repeated request, a late one, or a second phone that has
 * seen fewer answers never removes any. Nothing is graded here.
 */
export async function saveAnswers(user: QuizUser, attemptId: string, input: SubmitAttemptInput) {
  const attempt = await findOwnAttempt(user.id, attemptId);
  if (attempt.status !== QuizAttemptStatus.IN_PROGRESS) return { saved: false };

  const answers = savedAnswersOf({ answers: input.answers, questionIds: attempt.questionIds });
  const count = await prisma.$executeRaw(Prisma.sql`
    UPDATE "QuizAttempt"
    SET "answers" = (CASE WHEN jsonb_typeof("answers") = 'object' THEN "answers" ELSE '{}'::jsonb END)
      || ${JSON.stringify(answers)}::jsonb
    WHERE "id" = ${attempt.id} AND "userId" = ${user.id} AND "status" = 'IN_PROGRESS'`);
  return { saved: count > 0 };
}

/**
 * "Start exam": the time limit runs from now, not from when the paper was made,
 * so reading the rules costs the learner nothing. Safe to call again (the first
 * call wins), and ignored long after the paper was created, where the original
 * deadline stands.
 */
export async function beginAttempt(user: QuizUser, attemptId: string) {
  const attempt = await findOwnAttempt(user.id, attemptId);
  const canBegin =
    attempt.status === QuizAttemptStatus.IN_PROGRESS &&
    attempt.timeLimitSecs !== null &&
    attempt.begunAt === null &&
    Date.now() - attempt.startedAt.getTime() <= BEGIN_WINDOW_MS;

  if (canBegin) {
    const begunAt = new Date();
    await prisma.quizAttempt.updateMany({
      where: { id: attempt.id, userId: user.id, status: QuizAttemptStatus.IN_PROGRESS, begunAt: null },
      data: { begunAt, expiresAt: new Date(begunAt.getTime() + attempt.timeLimitSecs! * 1000) },
    });
  }

  const saved = canBegin ? await findOwnAttempt(user.id, attemptId) : attempt;
  return { attempt: attemptSummary(saved, await attemptSubjects(saved)) };
}

/** Splits `total` questions between subjects as evenly as their pool sizes allow. */
export function shareQuestions(total: number, available: number[]) {
  const quotas = available.map(() => 0);
  let left = Math.min(total, available.reduce((sum, n) => sum + n, 0));
  while (left > 0) {
    const open = available.flatMap((n, i) => (quotas[i] < n ? [i] : []));
    const each = Math.max(1, Math.floor(left / open.length));
    for (const i of open) {
      if (left === 0) break;
      const add = Math.min(each, available[i] - quotas[i], left);
      quotas[i] += add;
      left -= add;
    }
  }
  return quotas;
}

async function findOwnAttempt(userId: string, attemptId: string) {
  const attempt = await prisma.quizAttempt.findFirst({
    where: { id: attemptId, userId },
    include: { subject: { select: { id: true, name: true } } },
  });

  if (!attempt) {
    throw new AppError(404, 'Quiz attempt not found');
  }

  return attempt;
}

export async function getAttempt(user: QuizUser, attemptId: string) {
  const attempt = await findOwnAttempt(user.id, attemptId);

  if (attempt.status === QuizAttemptStatus.SUBMITTED) {
    return submittedAttemptView(attempt);
  }

  if (attempt.status === QuizAttemptStatus.INCOMPLETE) {
    return incompleteAttemptView(attempt);
  }

  if (attempt.status === QuizAttemptStatus.EXPIRED) {
    throw new AppError(410, 'This quiz attempt has expired. Please start a new one.');
  }

  const questions = await loadQuestionsInOrder(attempt.questionIds, false);
  return {
    attempt: attemptSummary(attempt, await attemptSubjects(attempt)),
    questions: questions.map(playableQuestion),
    savedAnswers: savedAnswersOf(attempt),
  };
}

/** Adds one marked paper to the learner's totals per topic, in one statement. */
export function addTopicStats(
  tx: Prisma.TransactionClient,
  { learnerId, userId, breakdown }: { learnerId: string; userId: string; breakdown: TopicBreakdown[] },
) {
  return tx.$executeRaw(Prisma.sql`
    INSERT INTO "UserTopicStat" ("learnerId", "topicId", "userId", "attempted", "correct", "lastAttemptAt")
    SELECT ${learnerId}::text, t."topicId", ${userId}::text, t."attempted", t."correct", (NOW() AT TIME ZONE 'UTC')
    FROM unnest(
      ${breakdown.map((topic) => topic.topicId)}::text[],
      ${breakdown.map((topic) => topic.attempted)}::int[],
      ${breakdown.map((topic) => topic.correct)}::int[]
    ) AS t("topicId", "attempted", "correct")
    ON CONFLICT ("learnerId", "topicId") DO UPDATE SET
      "attempted" = "UserTopicStat"."attempted" + EXCLUDED."attempted",
      "correct" = "UserTopicStat"."correct" + EXCLUDED."correct",
      "lastAttemptAt" = EXCLUDED."lastAttemptAt"
  `);
}

export async function submitAttempt(
  user: QuizUser,
  attemptId: string,
  input: SubmitAttemptInput,
) {
  const attempt = await findOwnAttempt(user.id, attemptId);

  // Submitting twice (e.g. a retry after a dropped connection) returns the
  // stored result instead of grading again.
  if (attempt.status === QuizAttemptStatus.SUBMITTED) {
    return submittedAttemptView(attempt);
  }

  if (attempt.status === QuizAttemptStatus.INCOMPLETE) {
    return incompleteAttemptView(attempt);
  }

  // An attempt set aside as expired is still taken: the learner may have
  // finished it with no network and only now got back online.
  const open = { in: [QuizAttemptStatus.IN_PROGRESS, QuizAttemptStatus.EXPIRED] };
  // Answers saved earlier count too, should this device be missing some.
  const given = { ...savedAnswersOf(attempt), ...input.answers };

  const questions = await prisma.question.findMany({
    where: { id: { in: attempt.questionIds } },
    select: {
      id: true,
      correctOptionId: true,
      topic: { select: { id: true, name: true, subjectId: true } },
    },
  });

  if (questions.length === 0) {
    throw new AppError(409, 'The questions for this attempt are no longer available');
  }

  // Grade on the server. Skipped questions count as attempted-but-wrong so
  // they show up as weak spots. Answers for questions that were never served
  // are ignored.
  const answers: Record<string, string> = {};
  const topics = new Map<string, TopicBreakdown>();
  let correctCount = 0;

  for (const question of questions) {
    const chosen = given[question.id];
    if (chosen !== undefined) answers[question.id] = chosen;

    const isCorrect = chosen === question.correctOptionId;
    if (isCorrect) correctCount += 1;

    const entry = topics.get(question.topic.id) ?? {
      topicId: question.topic.id,
      subjectId: question.topic.subjectId,
      name: question.topic.name,
      attempted: 0,
      correct: 0,
    };
    entry.attempted += 1;
    if (isCorrect) entry.correct += 1;
    topics.set(question.topic.id, entry);
  }

  const submittedAt = new Date();

  // Almost nothing answered (a paper submitted automatically, or opened and
  // handed straight in): record what was answered but do not grade it, so it
  // cannot show as 0%, turn every topic weak or earn XP and badges. An Arena
  // battle still needs a score for both players, so it is always graded.
  if (isIncomplete(Object.keys(answers).length, questions.length) && !attempt.isReview) {
    const inArena = (await prisma.arenaEntry.count({ where: { attemptId: attempt.id } })) > 0;
    if (!inArena) {
      await prisma.quizAttempt.updateMany({
        where: { id: attempt.id, userId: user.id, status: open },
        data: { status: QuizAttemptStatus.INCOMPLETE, submittedAt, answers },
      });
      const saved = await findOwnAttempt(user.id, attempt.id);
      return saved.status === QuizAttemptStatus.SUBMITTED
        ? submittedAttemptView(saved)
        : incompleteAttemptView(saved);
    }
  }

  const breakdown = [...topics.values()];
  const scorePercent = percent(correctCount, questions.length);
  const timedOut =
    attempt.expiresAt !== null &&
    submittedAt.getTime() > attempt.expiresAt.getTime() + SUBMIT_GRACE_MS;
  const learnerId = attempt.studentId ?? user.id;

  const claimed = await prisma.$transaction(async (tx) => {
    // Only one request can move the attempt to SUBMITTED, so a double
    // tap or a retry can never count the same quiz twice.
    const update = await tx.quizAttempt.updateMany({
      where: {
        id: attempt.id,
        userId: user.id,
        status: open,
      },
      data: {
        status: QuizAttemptStatus.SUBMITTED,
        submittedAt,
        correctCount,
        scorePercent,
        timedOut,
        answers,
        topicBreakdown: breakdown,
      },
    });

    if (update.count === 0) return false;

    await addTopicStats(tx, { learnerId, userId: user.id, breakdown });
    return true;
  });

  const saved = await findOwnAttempt(user.id, attempt.id);
  if (!claimed && saved.status !== QuizAttemptStatus.SUBMITTED) {
    throw new AppError(409, 'This quiz attempt could not be submitted. Please try again.');
  }

  return submittedAttemptView(saved);
}

export async function listAttempts(user: QuizUser, query: ListAttemptsQuery) {
  const rows = await prisma.quizAttempt.findMany({
    where: { userId: user.id, status: { not: QuizAttemptStatus.EXPIRED }, isDaily: false },
    orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
    take: query.limit + 1,
    ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
    select: {
      id: true,
      mode: true,
      status: true,
      studentId: true,
      totalQuestions: true,
      correctCount: true,
      scorePercent: true,
      startedAt: true,
      submittedAt: true,
      subjectIds: true,
      subject: { select: { id: true, name: true } },
    },
  });

  const hasMore = rows.length > query.limit;
  const page = hasMore ? rows.slice(0, query.limit) : rows;
  const attempts = await Promise.all(
    page.map(async ({ subjectIds, ...attempt }) => {
      const subjects = await attemptSubjects({ subject: attempt.subject, subjectIds });
      return {
        ...attempt,
        subject:
          subjects.length > 1
            ? { id: attempt.subject.id, name: subjectLabel(subjects) }
            : attempt.subject,
        subjects,
      };
    }),
  );

  return {
    attempts,
    nextCursor: hasMore ? attempts[attempts.length - 1].id : null,
  };
}

// ---------------------------------------------------------------------------
// Weak topics
// ---------------------------------------------------------------------------

export async function getWeakTopics(user: QuizUser, query: WeakTopicsQuery) {
  const learnerId = query.studentId
    ? await assertOwnsStudent(user, query.studentId)
    : user.id;

  const stats = await prisma.userTopicStat.findMany({
    where: {
      learnerId,
      userId: user.id,
      attempted: { gte: MIN_TOPIC_SAMPLE },
    },
    select: {
      attempted: true,
      correct: true,
      lastAttemptAt: true,
      topic: {
        select: {
          id: true,
          name: true,
          subject: { select: { id: true, name: true } },
        },
      },
    },
  });

  const topics = stats
    .map((stat) => {
      const accuracyPercent = percent(stat.correct, stat.attempted);
      return {
        topicId: stat.topic.id,
        name: stat.topic.name,
        subject: stat.topic.subject,
        attempted: stat.attempted,
        correct: stat.correct,
        accuracyPercent,
        isWeak: accuracyPercent < WEAK_TOPIC_BELOW_PERCENT,
        lastAttemptAt: stat.lastAttemptAt,
      };
    })
    .sort((a, b) => a.accuracyPercent - b.accuracyPercent)
    .slice(0, 50);

  // One tutoring suggestion per subject that has weak topics, shaped like the
  // intake form so the UI can pre-fill a request.
  const bySubject = new Map<string, typeof topics>();
  for (const topic of topics.filter((entry) => entry.isWeak)) {
    const list = bySubject.get(topic.subject.id) ?? [];
    list.push(topic);
    bySubject.set(topic.subject.id, list);
  }

  const tutoring = [...bySubject.values()].map((weak) => {
    const subjectTopics = topics.filter(
      (topic) => topic.subject.id === weak[0].subject.id,
    );
    const attempted = subjectTopics.reduce((sum, topic) => sum + topic.attempted, 0);
    const correct = subjectTopics.reduce((sum, topic) => sum + topic.correct, 0);

    return {
      subject: weak[0].subject,
      weakTopics: weak.slice(0, 5).map((topic) => ({
        topicId: topic.topicId,
        name: topic.name,
        accuracyPercent: topic.accuracyPercent,
      })),
      prefill: {
        studentId: query.studentId ?? null,
        subject: weak[0].subject.name,
        specificTopics: weak
          .slice(0, 5)
          .map((topic) => topic.name)
          .join(', '),
        currentLevel: levelForScore(percent(correct, attempted)),
      },
    };
  });

  return { topics, tutoring };
}

// ---------------------------------------------------------------------------
// Progress (reassessment)
// ---------------------------------------------------------------------------

type ProgressTopicPoint = { attempted: number; correct: number };

type TopicChange = 'improved' | 'declined' | 'steady';

// Compares how a learner did the first time against the latest time, per
// subject and per topic, using the per-attempt breakdown already stored on each
// submitted attempt (no extra writes and no schema change). `until` gives the
// comparison as it stood at that moment.
export async function getProgress(user: QuizUser, query: ProgressQuery, until?: Date) {
  const studentId = query.studentId
    ? await assertOwnsStudent(user, query.studentId)
    : null;

  const rows = await prisma.quizAttempt.findMany({
    where: {
      userId: user.id,
      studentId,
      status: QuizAttemptStatus.SUBMITTED,
      scorePercent: { not: null },
      isReview: false,
      ...(until ? { submittedAt: { lt: until } } : {}),
    },
    orderBy: { startedAt: 'desc' },
    take: PROGRESS_ATTEMPT_LIMIT,
    select: {
      id: true,
      subjectId: true,
      scorePercent: true,
      submittedAt: true,
      topicBreakdown: true,
      subjectIds: true,
      subject: { select: { id: true, name: true } },
    },
  });

  // Oldest first, so the first entry is the baseline and the last is the latest.
  // A mixed exam counts once per subject, scored on that subject's questions.
  const index = await getCatalogIndex();
  const attempts = rows.reverse().flatMap((attempt) => {
    if (attempt.subjectIds.length <= 1) return [attempt];
    const breakdown = (attempt.topicBreakdown ?? []) as TopicBreakdown[];
    return attempt.subjectIds.flatMap((subjectId) => {
      const topics = breakdown.filter(
        (topic) => topicSubjectId(topic, index.subjectIdByTopicId) === subjectId,
      );
      if (topics.length === 0) return [];
      const attempted = topics.reduce((sum, topic) => sum + topic.attempted, 0);
      const correct = topics.reduce((sum, topic) => sum + topic.correct, 0);
      return [
        {
          ...attempt,
          subjectId,
          subject: { id: subjectId, name: index.subjectsById.get(subjectId)?.name ?? 'Subject' },
          scorePercent: percent(correct, attempted),
          topicBreakdown: topics as unknown as Prisma.JsonValue,
        },
      ];
    });
  });

  const bySubject = new Map<string, typeof attempts>();
  for (const attempt of attempts) {
    const list = bySubject.get(attempt.subjectId) ?? [];
    list.push(attempt);
    bySubject.set(attempt.subjectId, list);
  }

  const subjects = [...bySubject.values()].map((list) => {
    const first = list[0];
    const latest = list[list.length - 1];
    const baselinePercent = first.scorePercent ?? 0;
    const latestPercent = latest.scorePercent ?? 0;

    const topicPoints = new Map<
      string,
      { name: string; runs: number; first: ProgressTopicPoint; latest: ProgressTopicPoint }
    >();

    for (const attempt of list) {
      const breakdown = (attempt.topicBreakdown ?? []) as TopicBreakdown[];
      for (const topic of breakdown) {
        const point = { attempted: topic.attempted, correct: topic.correct };
        const existing = topicPoints.get(topic.topicId);
        if (existing) {
          existing.runs += 1;
          existing.latest = point;
        } else {
          topicPoints.set(topic.topicId, {
            name: topic.name,
            runs: 1,
            first: point,
            latest: point,
          });
        }
      }
    }

    const topics = [...topicPoints.entries()]
      .filter(
        ([, topic]) =>
          topic.runs >= 2 &&
          topic.first.attempted >= MIN_TOPIC_COMPARE_SAMPLE &&
          topic.latest.attempted >= MIN_TOPIC_COMPARE_SAMPLE,
      )
      .map(([topicId, topic]) => {
        const baseline = percent(topic.first.correct, topic.first.attempted);
        const latestTopic = percent(topic.latest.correct, topic.latest.attempted);
        const changePoints = latestTopic - baseline;
        const change: TopicChange =
          changePoints >= TOPIC_CHANGE_POINTS
            ? 'improved'
            : changePoints <= -TOPIC_CHANGE_POINTS
              ? 'declined'
              : 'steady';
        return {
          topicId,
          name: topic.name,
          attempts: topic.runs,
          baselinePercent: baseline,
          latestPercent: latestTopic,
          changePoints,
          change,
        };
      })
      .sort((a, b) => b.changePoints - a.changePoints);

    return {
      subject: first.subject,
      attempts: list.length,
      baselinePercent,
      latestPercent,
      // Only a real comparison once there are two attempts to compare.
      changePoints: list.length >= 2 ? latestPercent - baselinePercent : null,
      trend: list.slice(-PROGRESS_TREND_POINTS).map((attempt) => ({
        attemptId: attempt.id,
        submittedAt: attempt.submittedAt,
        scorePercent: attempt.scorePercent ?? 0,
      })),
      topics,
    };
  });

  subjects.sort((a, b) => b.attempts - a.attempts);

  const comparable = subjects.filter((subject) => subject.changePoints !== null);

  return {
    totalAttempts: rows.length,
    subjects,
    summary: {
      subjectsCompared: comparable.length,
      subjectsImproved: comparable.filter((subject) => (subject.changePoints ?? 0) > 0)
        .length,
      topicsImproved: subjects.reduce(
        (sum, subject) => sum + subject.topics.filter((t) => t.change === 'improved').length,
        0,
      ),
    },
  };
}

// ---------------------------------------------------------------------------
// Next best actions
// ---------------------------------------------------------------------------

// Plain rules, no AI: the same results always give the same advice, and the
// advice can be explained to a student, a parent or a funder.
const REASSESS_AFTER_DAYS = 7;
const MAX_NEXT_ACTIONS = 4;
const MAX_PRACTISE_ACTIONS = 2;
const MISSION_QUESTION_COUNT = 10;
const DAY_MS = 24 * 60 * 60 * 1000;

type NextActionStart = {
  subjectId?: string;
  reviewMistakes?: boolean;
  topicIds?: string[];
  count: number;
  mode: QuizMode;
};

type NextAction = {
  id: string;
  type: 'DIAGNOSTIC' | 'FIX_MISTAKES' | 'PRACTISE_TOPIC' | 'TUTOR' | 'REASSESS';
  title: string;
  reason: string;
  start: NextActionStart | null;
  tutoring: {
    weakTopics: Array<{ topicId: string; name: string; accuracyPercent: number }>;
    prefill: {
      studentId: string | null;
      subject: string;
      specificTopics: string;
      currentLevel: CurrentLevel;
    };
  } | null;
};

type ProgressResult = Awaited<ReturnType<typeof getProgress>>;
type WeakTopicsResult = Awaited<ReturnType<typeof getWeakTopics>>;

function buildNextActions(progress: ProgressResult, weak: WeakTopicsResult, mistakesDue: number) {
  if (progress.totalAttempts === 0) {
    return {
      actions: [
        {
          id: 'diagnostic',
          type: 'DIAGNOSTIC',
          title: 'Take your first quiz',
          reason:
            'Pick a subject and answer a few questions. The results show which topics need work first.',
          start: null,
          tutoring: null,
        },
      ] satisfies NextAction[],
    };
  }

  const reviewActions: NextAction[] = [];
  if (mistakesDue > 0) {
    const count = Math.min(mistakesDue, MISSION_QUESTION_COUNT);
    reviewActions.push({
      id: 'fix-mistakes',
      type: 'FIX_MISTAKES',
      title: `Fix ${count} ${count === 1 ? 'question' : 'questions'} you got wrong`,
      reason: 'From your earlier quizzes. Trying them again a day later helps the right answer stick.',
      start: { reviewMistakes: true, count: MISSION_QUESTION_COUNT, mode: QuizMode.PRACTICE },
      tutoring: null,
    });
  }

  const practiceActions: NextAction[] = [];
  const reassessmentActions: NextAction[] = [];
  const supportActions: NextAction[] = [];
  const now = Date.now();

  // Work out where human support may be useful, but keep it behind the
  // learning actions. A teacher is an intervention after repeated evidence,
  // not the first destination after a low score.
  for (const subject of progress.subjects) {
    const persistent = subject.topics.filter((topic) => topic.latestPercent < WEAK_TOPIC_BELOW_PERCENT);
    const suggestion = weak.tutoring.find((entry) => entry.subject.id === subject.subject.id);
    if (persistent.length === 0 || !suggestion) continue;

    supportActions.push({
      id: `tutor-${subject.subject.id}`,
      type: 'TUTOR',
      title: `Get a tutor for ${subject.subject.name}`,
      reason: `${persistent
        .slice(0, 3)
        .map((topic) => topic.name)
        .join(', ')} stayed below ${WEAK_TOPIC_BELOW_PERCENT}% across ${Math.max(
        ...persistent.map((topic) => topic.attempts),
      )} quizzes. Practice alone may not be enough here.`,
      start: null,
      tutoring: {
        weakTopics: persistent.slice(0, 5).map((topic) => ({
          topicId: topic.topicId,
          name: topic.name,
          accuracyPercent: topic.latestPercent,
        })),
        prefill: {
          ...suggestion.prefill,
          specificTopics: persistent
            .slice(0, 5)
            .map((topic) => topic.name)
            .join(', '),
        },
      },
    });
  }

  // 1. Give every weak topic a short, focused mission, including topics that
  // may also need a teacher. Practice remains the student's next action.
  weak.topics
    .filter((topic) => topic.isWeak)
    .slice(0, MAX_PRACTISE_ACTIONS)
    .forEach((topic) => {
      practiceActions.push({
        id: `practise-${topic.topicId}`,
        type: 'PRACTISE_TOPIC',
        title: `Practise ${topic.name}`,
        reason: `${topic.subject.name}: you got ${topic.correct} of ${topic.attempted} right (${topic.accuracyPercent}%). ${MISSION_QUESTION_COUNT} questions on just this topic.`,
        start: {
          subjectId: topic.subject.id,
          topicIds: [topic.topicId],
          count: MISSION_QUESTION_COUNT,
          mode: QuizMode.PRACTICE,
        },
        tutoring: null,
      });
    });

  // 2. Reassess: one quiz cannot show progress, and old results go stale.
  for (const subject of progress.subjects) {
    const last = subject.trend[subject.trend.length - 1];
    const lastAt = last?.submittedAt ? new Date(last.submittedAt).getTime() : now;
    const daysSince = Math.floor((now - lastAt) / DAY_MS);

    let reason: string | null = null;
    if (subject.attempts === 1) {
      reason = 'You have taken one quiz here. A second one shows whether you are improving.';
    } else if (daysSince >= REASSESS_AFTER_DAYS) {
      reason = `Your last ${subject.subject.name} quiz was ${daysSince} days ago. Retake it to measure progress.`;
    }
    if (!reason) continue;

    reassessmentActions.push({
      id: `reassess-${subject.subject.id}`,
      type: 'REASSESS',
      title: `Test yourself again in ${subject.subject.name}`,
      reason,
      start: {
        subjectId: subject.subject.id,
        count: 10,
        mode: QuizMode.PRACTICE,
      },
      tutoring: null,
    });
  }

  // Preserve room for one support recommendation without allowing it to take
  // over the learning plan. The API order is also the visual priority in the
  // student experience: practise, reassess, then get human support if needed.
  const learningActions = [...reviewActions, ...practiceActions, ...reassessmentActions];
  const actions = [
    ...learningActions.slice(0, supportActions.length > 0 ? MAX_NEXT_ACTIONS - 1 : MAX_NEXT_ACTIONS),
    ...supportActions.slice(0, 1),
  ];

  return { actions };
}

export async function getNextActions(user: QuizUser, query: ProgressQuery) {
  const [progress, weak, mistakes] = await Promise.all([
    getProgress(user, query),
    getWeakTopics(user, query),
    collectMistakes(user.id, query.studentId ?? null),
  ]);
  return buildNextActions(progress, weak, mistakes.due.length);
}

async function examPlanFor(
  userId: string,
  exams: Array<{ id: string }>,
  subjects: Array<{ id: string; name: string; topics: Array<{ id: string; name: string }> }>,
  examDate: Date | null,
) {
  // Only topics that really have questions for this learner's exams count.
  const topics: ExamPlanTopic[] = [];
  for (const subject of subjects) {
    const pools = await Promise.all(
      exams.map(async (exam) => ({
        examId: exam.id,
        topicIds: new Set((await getQuestionPool(exam.id, subject.id)).map((question) => question.topicId)),
      })),
    );
    for (const topic of subject.topics) {
      const examId = pools.find((pool) => pool.topicIds.has(topic.id))?.examId;
      if (examId) {
        topics.push({ topicId: topic.id, name: topic.name, subjectId: subject.id, subjectName: subject.name, examId });
      }
    }
  }

  const rows = await prisma.userTopicStat.findMany({
    where: { learnerId: userId, userId },
    select: { topicId: true, attempted: true, correct: true },
  });

  const today = Date.parse(`${lagosDay(new Date())}T00:00:00Z`);
  const daysLeft = examDate ? Math.round((Date.parse(`${examDate.toISOString().slice(0, 10)}T00:00:00Z`) - today) / DAY_MS) : null;

  return buildExamPlan({
    topics,
    stats: new Map(rows.map((row) => [row.topicId, row])),
    daysLeft: daysLeft !== null && daysLeft >= 0 ? daysLeft : null,
    coveredAfter: MIN_TOPIC_SAMPLE,
  });
}

// One round trip for the practice home. The independent database reads run in
// parallel, and next actions reuse the same progress and weak-topic results
// instead of querying them a second time.
export async function getPracticeOverview(user: QuizUser, query: ProgressQuery) {
  const [rawCatalog, history, progress, weak, learnerProfile, mistakes] = await Promise.all([
    getCatalog(),
    listAttempts(user, { limit: 6 }),
    getProgress(user, query),
    getWeakTopics(user, query),
    user.role === Role.STUDENT || user.role === Role.PARENT
      ? prisma.learnerProfile.findUnique({
          where: { userId: user.id },
          select: { externalExams: true, subjectIds: true, examDate: true },
        })
      : null,
    collectMistakes(user.id, query.studentId ?? null),
  ]);

  const selectedExamNames = new Set(
    (learnerProfile?.externalExams ?? []).map((name) => name.trim().toLowerCase()),
  );
  const matchedExams = rawCatalog.exams.filter((exam) =>
    selectedExamNames.has(exam.name.trim().toLowerCase()),
  );
  const selectedSubjectIds = new Set(learnerProfile?.subjectIds ?? []);
  const visibleSubjects = selectedSubjectIds.size
    ? rawCatalog.subjects.filter((subject) => selectedSubjectIds.has(subject.id))
    : rawCatalog.subjects;
  // A custom examination can be saved before its content is configured. Keep
  // available content visible in that case and tell the client which goals are
  // still unavailable instead of presenting an empty product.
  const visibleExams = matchedExams.length > 0 ? matchedExams : rawCatalog.exams;
  const visibleExamIds = new Set(visibleExams.map((exam) => exam.id));
  const visibleSubjectIds = new Set(visibleSubjects.map((subject) => subject.id));
  const catalog = {
    exams: visibleExams,
    subjects: visibleSubjects,
    availability: rawCatalog.availability.filter(
      (row) =>
        visibleSubjectIds.has(row.subjectId) &&
        (row.examId === null || visibleExamIds.has(row.examId)),
    ),
  };
  const matchedExamNames = new Set(matchedExams.map((exam) => exam.name.trim().toLowerCase()));

  const examPlan =
    learnerProfile && matchedExams.length > 0 && selectedSubjectIds.size > 0
      ? await examPlanFor(user.id, matchedExams, visibleSubjects, learnerProfile.examDate)
      : null;

  return {
    catalog,
    history,
    progress,
    weak,
    learningPlan: learnerProfile
      ? {
          externalExams: learnerProfile.externalExams,
          unavailableExams: learnerProfile.externalExams.filter(
            (name) => !matchedExamNames.has(name.trim().toLowerCase()),
          ),
          subjectIds: learnerProfile.subjectIds,
        }
      : null,
    mistakes: { due: mistakes.due.length, tomorrow: mistakes.tomorrow },
    examPlan,
    ...buildNextActions(progress, weak, mistakes.due.length),
  };
}
