-- M-3: Pro codes for schools, ambassadors, and the mini-mock for live events.
-- Safe to run more than once.

ALTER TABLE "ProBonus" ADD COLUMN IF NOT EXISTS "source" TEXT NOT NULL DEFAULT 'INVITE';

ALTER TABLE "PlanPurchase" ADD COLUMN IF NOT EXISTS "offerEventId" TEXT;

CREATE TABLE IF NOT EXISTS "ProCodeBatch" (
  "id" TEXT PRIMARY KEY,
  "buyer" TEXT NOT NULL,
  "days" INTEGER NOT NULL,
  "amount" INTEGER NOT NULL,
  "bankReference" TEXT,
  "note" TEXT,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "createdById" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX IF NOT EXISTS "ProCodeBatch_bankReference_key" ON "ProCodeBatch"("bankReference");

CREATE TABLE IF NOT EXISTS "ProCode" (
  "id" TEXT PRIMARY KEY,
  "batchId" TEXT NOT NULL REFERENCES "ProCodeBatch"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "code" TEXT NOT NULL,
  "userId" TEXT REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  "usedAt" TIMESTAMP(3),
  "cancelledAt" TIMESTAMP(3)
);

CREATE UNIQUE INDEX IF NOT EXISTS "ProCode_code_key" ON "ProCode"("code");
CREATE UNIQUE INDEX IF NOT EXISTS "ProCode_batchId_userId_key" ON "ProCode"("batchId", "userId");
CREATE INDEX IF NOT EXISTS "ProCode_userId_idx" ON "ProCode"("userId");

CREATE TABLE IF NOT EXISTS "Ambassador" (
  "userId" TEXT PRIMARY KEY REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "school" TEXT NOT NULL,
  "createdById" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "endedAt" TIMESTAMP(3)
);

CREATE TABLE IF NOT EXISTS "AmbassadorReward" (
  "userId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "number" INTEGER NOT NULL,
  "earnedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "airtimeSentAt" TIMESTAMP(3),
  "sentById" TEXT,
  PRIMARY KEY ("userId", "number")
);

CREATE TABLE IF NOT EXISTS "MockEvent" (
  "id" TEXT PRIMARY KEY,
  "code" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "papers" JSONB NOT NULL,
  "startsAt" TIMESTAMP(3) NOT NULL,
  "endsAt" TIMESTAMP(3) NOT NULL,
  "offerPrice" INTEGER,
  "offerEndsAt" TIMESTAMP(3),
  "createdById" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX IF NOT EXISTS "MockEvent_code_key" ON "MockEvent"("code");

CREATE TABLE IF NOT EXISTS "MockEntry" (
  "id" TEXT PRIMARY KEY,
  "eventId" TEXT NOT NULL REFERENCES "MockEvent"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "userId" TEXT REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "guestKey" TEXT,
  "claimedAt" TIMESTAMP(3),
  "source" TEXT,
  "subjectSlugs" TEXT[],
  "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "submittedAt" TIMESTAMP(3),
  "answers" JSONB,
  "correctCount" INTEGER,
  "totalQuestions" INTEGER NOT NULL,
  "topicBreakdown" JSONB,
  "attemptId" TEXT REFERENCES "QuizAttempt"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "MockEntry_attemptId_key" ON "MockEntry"("attemptId");
CREATE UNIQUE INDEX IF NOT EXISTS "MockEntry_eventId_userId_key" ON "MockEntry"("eventId", "userId");
CREATE UNIQUE INDEX IF NOT EXISTS "MockEntry_eventId_guestKey_key" ON "MockEntry"("eventId", "guestKey");
CREATE INDEX IF NOT EXISTS "MockEntry_userId_idx" ON "MockEntry"("userId");

SELECT to_regclass('"ProCode"') AS codes, to_regclass('"Ambassador"') AS ambassadors, to_regclass('"MockEntry"') AS mock_entries;
