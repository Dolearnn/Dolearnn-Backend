import { Router } from 'express';
import { AppError, asyncHandler } from '../../lib/http';
import { requireAuth } from '../../middleware/auth';
import { rateLimit } from '../../middleware/rate-limit';
import {
  leaderboardPrivacySchema,
  listAttemptsQuerySchema,
  progressQuerySchema,
  startAttemptSchema,
  submitAttemptSchema,
  weakTopicsQuerySchema,
} from './quiz.schemas';
import { aiExplanationsEnabled, explainQuestion } from './quiz-ai.service';
import { getAchievements } from './quiz-achievements.service';
import { getDiagnosis, readDiagnosis } from './quiz-diagnosis.service';
import {
  getRewards,
  getWeeklyLeaderboard,
  setLeaderboardPrivacy,
} from './quiz-rewards.service';
import {
  getAttempt,
  getCatalog,
  getNextActions,
  getPracticeOverview,
  getProgress,
  getWeakTopics,
  listAttempts,
  beginAttempt,
  saveAnswers,
  startAttempt,
  submitAttempt,
} from './quiz.service';

export const quizRoutes = Router();

function getRouteParam(value: string | string[], name: string) {
  if (Array.isArray(value)) {
    throw new AppError(400, `Invalid ${name}`);
  }
  return value;
}

const byUser = (req: { user?: { id: string } }) => req.user?.id ?? 'anonymous';

// Public: exams, subjects and topics. Cached in memory and by browsers/CDNs,
// so browsing the quiz section costs the database nothing.
quizRoutes.get(
  '/catalog',
  asyncHandler(async (_req, res) => {
    const catalog = await getCatalog();
    res.set('Cache-Control', 'public, max-age=60, stale-while-revalidate=300');
    res.json({ ...catalog, ai: { explanations: aiExplanationsEnabled() } });
  }),
);

quizRoutes.use(requireAuth);

quizRoutes.post(
  '/attempts',
  rateLimit({
    keyPrefix: 'quiz-start',
    windowMs: 10 * 60 * 1000,
    max: 30,
    message: 'You are starting quizzes too quickly. Please wait a few minutes.',
    keyGenerator: byUser,
  }),
  asyncHandler(async (req, res) => {
    const input = startAttemptSchema.parse(req.body);
    const result = await startAttempt(req.user!, input);
    res.status(201).json(result);
  }),
);

quizRoutes.get(
  '/attempts',
  asyncHandler(async (req, res) => {
    const query = listAttemptsQuerySchema.parse(req.query);
    const result = await listAttempts(req.user!, query);
    res.json(result);
  }),
);

quizRoutes.get(
  '/attempts/:attemptId',
  asyncHandler(async (req, res) => {
    const attemptId = getRouteParam(req.params.attemptId, 'attempt id');
    const result = await getAttempt(req.user!, attemptId);
    res.json(result);
  }),
);

quizRoutes.post(
  '/attempts/:attemptId/begin',
  asyncHandler(async (req, res) => {
    const attemptId = getRouteParam(req.params.attemptId, 'attempt id');
    const result = await beginAttempt(req.user!, attemptId);
    res.json(result);
  }),
);

// Autosave: the answers chosen so far. Sent a moment after each choice.
quizRoutes.put(
  '/attempts/:attemptId/answers',
  rateLimit({
    keyPrefix: 'quiz-autosave',
    windowMs: 10 * 60 * 1000,
    max: 600,
    message: 'Too many saves. Your answers are still kept on this device.',
    keyGenerator: (req) => req.user?.id ?? 'anonymous',
  }),
  asyncHandler(async (req, res) => {
    const attemptId = getRouteParam(req.params.attemptId, 'attempt id');
    const input = submitAttemptSchema.parse(req.body);
    res.json(await saveAnswers(req.user!, attemptId, input));
  }),
);

quizRoutes.post(
  '/attempts/:attemptId/submit',
  rateLimit({
    keyPrefix: 'quiz-submit',
    windowMs: 10 * 60 * 1000,
    max: 60,
    message: 'Too many submissions. Please wait a few minutes.',
    keyGenerator: byUser,
  }),
  asyncHandler(async (req, res) => {
    const attemptId = getRouteParam(req.params.attemptId, 'attempt id');
    const input = submitAttemptSchema.parse(req.body);
    const result = await submitAttempt(req.user!, attemptId, input);
    res.json(result);
  }),
);

quizRoutes.post(
  '/attempts/:attemptId/questions/:questionId/explain',
  rateLimit({
    keyPrefix: 'quiz-explain',
    windowMs: 60 * 60 * 1000,
    max: 60,
    message: 'You have asked for a lot of explanations. Please try again later.',
    keyGenerator: byUser,
  }),
  asyncHandler(async (req, res) => {
    const attemptId = getRouteParam(req.params.attemptId, 'attempt id');
    const questionId = getRouteParam(req.params.questionId, 'question id');
    res.json(await explainQuestion(req.user!.id, attemptId, questionId));
  }),
);

quizRoutes.get(
  '/attempts/:attemptId/diagnosis',
  asyncHandler(async (req, res) => {
    const attemptId = getRouteParam(req.params.attemptId, 'attempt id');
    res.json(await readDiagnosis(req.user!.id, attemptId));
  }),
);

// Asks the AI, so only when the learner does.
quizRoutes.post(
  '/attempts/:attemptId/diagnosis',
  rateLimit({
    keyPrefix: 'quiz-diagnosis',
    windowMs: 60 * 60 * 1000,
    max: 30,
    message: 'You have asked for a lot of diagnoses. Please try again later.',
    keyGenerator: byUser,
  }),
  asyncHandler(async (req, res) => {
    const attemptId = getRouteParam(req.params.attemptId, 'attempt id');
    res.json(await getDiagnosis(req.user!.id, attemptId));
  }),
);

quizRoutes.get(
  '/overview',
  asyncHandler(async (req, res) => {
    const query = progressQuerySchema.parse(req.query);
    res.json(await getPracticeOverview(req.user!, query));
  }),
);

quizRoutes.get(
  '/progress',
  asyncHandler(async (req, res) => {
    const query = progressQuerySchema.parse(req.query);
    res.json(await getProgress(req.user!, query));
  }),
);

// XP, level and streak for the caller (or one of a family's children).
quizRoutes.get(
  '/rewards',
  asyncHandler(async (req, res) => {
    const query = progressQuerySchema.parse(req.query);
    res.json(await getRewards(req.user!, query));
  }),
);

// This week's top learners by XP, plus the caller's own rank.
quizRoutes.get(
  '/leaderboard',
  asyncHandler(async (req, res) => {
    const query = progressQuerySchema.parse(req.query);
    res.json(await getWeeklyLeaderboard(req.user!, query));
  }),
);

// Badges and this week's missions for the caller (or one of a family's children).
quizRoutes.get(
  '/achievements',
  asyncHandler(async (req, res) => {
    const query = progressQuerySchema.parse(req.query);
    res.json(await getAchievements(req.user!, query));
  }),
);

// Hide or show the caller's (or their child's) name on the leaderboard.
quizRoutes.patch(
  '/leaderboard/privacy',
  asyncHandler(async (req, res) => {
    const input = leaderboardPrivacySchema.parse(req.body);
    res.json(await setLeaderboardPrivacy(req.user!, input));
  }),
);

quizRoutes.get(
  '/next-actions',
  asyncHandler(async (req, res) => {
    const query = progressQuerySchema.parse(req.query);
    res.json(await getNextActions(req.user!, query));
  }),
);

quizRoutes.get(
  '/weak-topics',
  asyncHandler(async (req, res) => {
    const query = weakTopicsQuerySchema.parse(req.query);
    const result = await getWeakTopics(req.user!, query);
    res.json(result);
  }),
);
