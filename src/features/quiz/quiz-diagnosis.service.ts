import Anthropic from '@anthropic-ai/sdk';
import { QuizAttemptStatus } from '@prisma/client';
import { env } from '../../config/env';
import { AppError } from '../../lib/http';
import { prisma } from '../../lib/prisma';
import { askAi, getAiBudget } from '../ai/ai-spend';
import { aiExplanationsEnabled } from './quiz-ai.service';
import { attemptSubjects, sameSubjectsWhere, subjectLabel } from './quiz.service';
import {
  DIAGNOSIS_SYSTEM_PROMPT,
  buildDiagnosisPrompt,
  formatSections,
  rulesSections,
  verifyAiSummary,
  type DiagnosisFacts,
} from './quiz-diagnosis';

type TopicBreakdown = {
  topicId: string;
  name: string;
  attempted: number;
  correct: number;
};

export type DiagnosisResult = {
  diagnosis: string;
  // AI when the model wrote (and passed verification); RULES for the built-in wording.
  source: 'AI' | 'RULES';
  cached: boolean;
  // Asking for the AI's wording would write a new one.
  canAskAi: boolean;
};

// Stored in place of a model name when the AI's answer could not be used, so
// opening the same result again never pays for another try.
const BUILT_IN = 'built-in';

async function loadFacts(userId: string, attemptId: string): Promise<DiagnosisFacts> {
  const attempt = await prisma.quizAttempt.findFirst({
    where: { id: attemptId, userId },
    select: {
      status: true,
      studentId: true,
      subjectId: true,
      subjectIds: true,
      isReview: true,
      submittedAt: true,
      scorePercent: true,
      correctCount: true,
      totalQuestions: true,
      topicBreakdown: true,
      subject: { select: { id: true, name: true } },
    },
  });

  if (!attempt) throw new AppError(404, 'Quiz attempt not found');
  if (attempt.status !== QuizAttemptStatus.SUBMITTED || !attempt.submittedAt) {
    throw new AppError(409, 'Submit the quiz to see your diagnosis.');
  }

  const breakdown = (attempt.topicBreakdown ?? []) as TopicBreakdown[];
  const learnerId = attempt.studentId ?? userId;

  const [previous, stats] = await Promise.all([
    prisma.quizAttempt.findFirst({
      where: {
        userId,
        studentId: attempt.studentId,
        ...sameSubjectsWhere(attempt),
        status: QuizAttemptStatus.SUBMITTED,
        scorePercent: { not: null },
        submittedAt: { lt: attempt.submittedAt },
      },
      orderBy: { submittedAt: 'desc' },
      select: { scorePercent: true },
    }),
    prisma.userTopicStat.findMany({
      where: { learnerId, topicId: { in: breakdown.map((topic) => topic.topicId) } },
      select: { topicId: true, attempted: true, correct: true },
    }),
  ]);

  const overall = new Map(stats.map((stat) => [stat.topicId, stat]));

  return {
    subjectName: subjectLabel(await attemptSubjects(attempt)),
    scorePercent: attempt.scorePercent ?? 0,
    correctCount: attempt.correctCount ?? 0,
    totalQuestions: attempt.totalQuestions,
    previousScorePercent: attempt.isReview ? null : previous?.scorePercent ?? null,
    topics: breakdown.map((topic) => {
      const total = overall.get(topic.topicId);
      return {
        name: topic.name,
        correct: topic.correct,
        attempted: topic.attempted,
        // The stats row already includes this quiz, but never report less than
        // this quiz alone.
        overallCorrect: Math.max(total?.correct ?? 0, topic.correct),
        overallAttempted: Math.max(total?.attempted ?? 0, topic.attempted),
      };
    }),
  };
}

// Asks the model to word the summary. Never throws, so the learner still gets the
// rules-based summary: null when the model could not be asked (worth another try
// later), UNUSABLE when its answer was paid for but failed verification.
const UNUSABLE = Symbol('unusable');

async function writeWithAi(facts: DiagnosisFacts, attemptId: string): Promise<string | typeof UNUSABLE | null> {
  try {
    const response = await askAi('RESULT_SUMMARY', {
      model: env.AI_MODEL,
      max_tokens: 2048,
      // A short summary of facts we hand over: no need for deep reasoning.
      output_config: { effort: 'low' },
      // If a safety filter wrongly declines, retry on a fallback model.
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      system: DIAGNOSIS_SYSTEM_PROMPT,
      messages: [{ role: 'user', content: buildDiagnosisPrompt(facts) }],
    });

    if (response.stop_reason === 'refusal' || response.stop_reason === 'max_tokens') {
      console.error(`Diagnosis for ${attemptId} stopped: ${response.stop_reason}`);
      return UNUSABLE;
    }

    const text = response.content
      .flatMap((block) => (block.type === 'text' ? [block.text] : []))
      .join('\n')
      .trim();

    const problem = text ? verifyAiSummary(text, facts) : 'empty answer';
    if (problem) {
      console.warn(`Diagnosis for ${attemptId} rejected: ${problem}`);
      return UNUSABLE;
    }

    return text;
  } catch (error) {
    if (error instanceof Anthropic.AuthenticationError) {
      console.error('Anthropic rejected the API key', error.message);
    } else if (error instanceof Anthropic.APIError) {
      console.error(`Anthropic API error ${error.status} while writing a diagnosis`, error.message);
    } else if (!(error instanceof AppError)) {
      console.error('Diagnosis failed', error);
    }
    return null;
  }
}

const builtIn = (facts: DiagnosisFacts, canAskAi: boolean): DiagnosisResult => ({
  diagnosis: formatSections(rulesSections(facts)),
  source: 'RULES',
  cached: false,
  canAskAi,
});

async function storedDiagnosis(facts: DiagnosisFacts, attemptId: string): Promise<DiagnosisResult | null> {
  const stored = await prisma.attemptDiagnosis.findUnique({ where: { attemptId }, select: { body: true, model: true } });
  if (!stored) return null;
  if (stored.model === BUILT_IN) return builtIn(facts, false);
  return { diagnosis: stored.body, source: 'AI', cached: true, canAskAi: false };
}

/** For the result page: what is already there, or the built-in wording. Never calls the AI. */
export async function readDiagnosis(userId: string, attemptId: string): Promise<DiagnosisResult> {
  // Checks ownership and that the quiz was submitted before anything else.
  const facts = await loadFacts(userId, attemptId);
  if (!aiExplanationsEnabled()) return builtIn(facts, false);
  const stored = await storedDiagnosis(facts, attemptId);
  if (stored) return stored;
  // A result page never fails because the spending could not be read: it only loses the button.
  const canAskAi = await getAiBudget().then(
    (budget) => !budget.reached,
    (error: Error) => {
      console.error('Could not read the AI spending:', error.message);
      return false;
    },
  );
  return builtIn(facts, canAskAi);
}

// Two requests for the same attempt at once share one model call.
const inflight = new Map<string, Promise<DiagnosisResult>>();

/** When the learner asks for it: the AI's wording, written once and then reused. */
export async function getDiagnosis(userId: string, attemptId: string): Promise<DiagnosisResult> {
  const facts = await loadFacts(userId, attemptId);
  if (!aiExplanationsEnabled()) return builtIn(facts, false);

  const stored = await storedDiagnosis(facts, attemptId);
  if (stored) return stored;

  const pending = inflight.get(attemptId);
  if (pending) return pending;

  const generation = (async (): Promise<DiagnosisResult> => {
    const text = await writeWithAi(facts, attemptId);
    if (text === null) return builtIn(facts, false);
    const result: DiagnosisResult =
      text === UNUSABLE ? builtIn(facts, false) : { diagnosis: text, source: 'AI', cached: false, canAskAi: false };
    // If another server instance saved one first, the stored one stays.
    await prisma.attemptDiagnosis.createMany({
      data: [{ attemptId, body: result.diagnosis, model: text === UNUSABLE ? BUILT_IN : env.AI_MODEL }],
      skipDuplicates: true,
    });
    return result;
  })();

  inflight.set(attemptId, generation);
  try {
    return await generation;
  } finally {
    inflight.delete(attemptId);
  }
}
