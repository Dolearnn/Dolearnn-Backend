-- Phase 3, P3-4: what the Daily quiz is made of. One row, changed on Content, Daily quiz.
-- Without a row the defaults in src/features/daily/daily-questions.ts apply.
-- Safe to run more than once.

CREATE TABLE IF NOT EXISTS "DailySettings" (
  "id" TEXT PRIMARY KEY DEFAULT 'default',
  "examSlug" TEXT NOT NULL,
  "subjects" JSONB NOT NULL,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
