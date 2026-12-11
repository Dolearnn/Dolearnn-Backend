-- Week 0 fixes. Additive and safe to run more than once.
--
-- 1. INCOMPLETE: a quiz or exam handed in with under 10% answered is no longer
--    graded as 0%. It stays out of scores, weak topics, progress, XP, badges
--    and the free plan's counts.
-- 2. topicIds: the topics the learner picked, so "vs last time" only compares
--    a quiz with an earlier one on the same topics.
-- 3. begunAt: an exam's time limit starts when the learner presses
--    "Start exam", not while they read the rules.
-- 4. failedSignIns: wrong passwords in a row, so admins are told after three
--    and can send the learner a reset link.
--
-- Run this BEFORE deploying the backend that uses it:
--   npx prisma db execute --file prisma/week0.sql --schema prisma/schema.prisma

ALTER TYPE "QuizAttemptStatus" ADD VALUE IF NOT EXISTS 'INCOMPLETE';

ALTER TABLE "QuizAttempt" ADD COLUMN IF NOT EXISTS "topicIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "QuizAttempt" ADD COLUMN IF NOT EXISTS "begunAt" TIMESTAMP(3);

ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "failedSignIns" INTEGER NOT NULL DEFAULT 0;
