-- S-4: what the AI costs, and the monthly limit on it.
-- One row per day, feature and model, so the table stays small however many calls there are.
-- Without an AiSettings row the limit in src/features/ai/ai-spend.ts applies.
-- Safe to run more than once.

CREATE TABLE IF NOT EXISTS "AiUsageDay" (
  "day" TEXT NOT NULL,
  "feature" TEXT NOT NULL,
  "model" TEXT NOT NULL,
  "calls" INTEGER NOT NULL DEFAULT 0,
  "costMicros" BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY ("day", "feature", "model")
);

CREATE TABLE IF NOT EXISTS "AiSettings" (
  "id" TEXT PRIMARY KEY DEFAULT 'default',
  "monthlyLimitUsd" INTEGER NOT NULL,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
