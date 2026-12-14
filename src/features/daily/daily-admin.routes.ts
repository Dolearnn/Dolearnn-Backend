import { Router } from 'express';
import { Role } from '@prisma/client';
import { asyncHandler } from '../../lib/http';
import { requireAuth, requireRole } from '../../middleware/auth';
import { prisma } from '../../lib/prisma';
import { DAILY_TOTAL, dailyChoices, dailyPlanSchema, getDailyPlan, loadDailyQuestions, saveDailyPlan } from './daily-questions';
import { todaysQuiz } from './daily.service';

/*
 * Admin: what the Daily is made of, today's questions, and who played.
 * The questions themselves are edited in the question bank.
 */
export const dailyAdminRoutes = Router();

dailyAdminRoutes.use(requireAuth, requireRole(Role.ADMIN));

dailyAdminRoutes.get(
  '/settings',
  asyncHandler(async (_req, res) => {
    const [plan, exams] = await Promise.all([getDailyPlan(), dailyChoices()]);
    res.json({ plan, exams, total: DAILY_TOTAL });
  }),
);

// Used from the next quiz on: today's is already made, and everyone gets the same one.
dailyAdminRoutes.put(
  '/settings',
  asyncHandler(async (req, res) => {
    res.json({ plan: await saveDailyPlan(dailyPlanSchema.parse(req.body)) });
  }),
);

dailyAdminRoutes.get(
  '/today',
  asyncHandler(async (_req, res) => {
    const quiz = await todaysQuiz();
    res.json({ day: quiz.day, number: quiz.number, questions: await loadDailyQuestions(quiz.questionIds) });
  }),
);

// How many people took each of the last two weeks' quizzes, newest first.
dailyAdminRoutes.get(
  '/stats',
  asyncHandler(async (_req, res) => {
    const quizzes = await prisma.dailyQuiz.findMany({
      orderBy: { day: 'desc' },
      take: 14,
      select: { id: true, day: true, number: true },
    });
    const entries = await prisma.dailyEntry.findMany({
      where: { dailyQuizId: { in: quizzes.map((quiz) => quiz.id) } },
      select: { dailyQuizId: true, userId: true, finishedAt: true, correctCount: true },
    });

    const days = quizzes.map((quiz) => {
      const all = entries.filter((entry) => entry.dailyQuizId === quiz.id);
      const finished = all.filter((entry) => entry.finishedAt);
      const members = finished.filter((entry) => entry.userId).length;
      return {
        day: quiz.day,
        number: quiz.number,
        played: finished.length,
        members,
        guests: finished.length - members,
        // Opened the quiz but never finished it.
        dropped: all.length - finished.length,
        averageScore: finished.length
          ? Math.round((finished.reduce((sum, entry) => sum + entry.correctCount, 0) / finished.length) * 10) / 10
          : null,
      };
    });
    res.json({ days });
  }),
);
