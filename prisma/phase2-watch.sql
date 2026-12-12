-- Phase 2, P2-5: Students to watch.
-- One row per flag raised on a learner, with who handled it, and one row of
-- settings for when flags are raised. Safe to run more than once.

CREATE TABLE IF NOT EXISTS "WatchFlag" (
  "id"          TEXT PRIMARY KEY,
  "userId"      TEXT NOT NULL REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  -- INACTIVE, LOCKED_OUT, MISSED_CLASS, SCORE_DROP, STUCK, PRO_ENDING or FREE_LIMIT
  "type"        TEXT NOT NULL,
  "detail"      TEXT NOT NULL,
  "raisedAt"    TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "handledAt"   TIMESTAMP(3),
  "handledById" TEXT REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  "note"        TEXT,
  -- When the reason for the flag went away (they practised again, renewed...).
  "clearedAt"   TIMESTAMP(3)
);

-- A learner has at most one live flag of each kind, handled or not.
CREATE UNIQUE INDEX IF NOT EXISTS "WatchFlag_live_key" ON "WatchFlag"("userId", "type") WHERE "clearedAt" IS NULL;
CREATE INDEX IF NOT EXISTS "WatchFlag_userId_idx" ON "WatchFlag"("userId");
CREATE INDEX IF NOT EXISTS "WatchFlag_clearedAt_handledAt_idx" ON "WatchFlag"("clearedAt", "handledAt");
CREATE INDEX IF NOT EXISTS "WatchFlag_handledAt_idx" ON "WatchFlag"("handledAt");

CREATE TABLE IF NOT EXISTS "WatchSettings" (
  "id"              TEXT PRIMARY KEY DEFAULT 'default',
  "inactiveDays"    INTEGER NOT NULL DEFAULT 5,
  "failedSignIns"   INTEGER NOT NULL DEFAULT 3,
  "missedClasses"   INTEGER NOT NULL DEFAULT 2,
  "scoreDropPoints" INTEGER NOT NULL DEFAULT 10,
  "stuckWeeks"      INTEGER NOT NULL DEFAULT 3,
  "proEndingDays"   INTEGER NOT NULL DEFAULT 5,
  "freeLimitDays"   INTEGER NOT NULL DEFAULT 3,
  "updatedAt"       TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
