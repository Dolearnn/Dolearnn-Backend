-- Phase 2, P2-6: My Week.
-- The learner's weekly targets (kept until they change them) and their Sunday
-- self-check, one per week. Safe to run more than once.

CREATE TABLE IF NOT EXISTS "WeeklyGoal" (
  "userId"       TEXT PRIMARY KEY REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "practiceDays" INTEGER NOT NULL,
  "classes"      INTEGER NOT NULL DEFAULT 0,
  "retakes"      INTEGER NOT NULL DEFAULT 0,
  "createdAt"    TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"    TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS "SelfCheck" (
  "id"         TEXT PRIMARY KEY,
  "userId"     TEXT NOT NULL REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  -- Monday of the week it is about, in Lagos: 2026-12-07
  "weekStart"  TEXT NOT NULL,
  -- 1 not confident, 2 a little, 3 fairly, 4 very
  "confidence" INTEGER NOT NULL,
  "hardest"    TEXT NOT NULL,
  -- ALL, SOME or NONE; empty when the learner had no live class that week
  "attended"   TEXT,
  -- The teachers of the learner's classes that week, who can read the answers
  "teacherIds" TEXT[] NOT NULL DEFAULT '{}',
  "createdAt"  TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX IF NOT EXISTS "SelfCheck_userId_weekStart_key" ON "SelfCheck"("userId", "weekStart");
CREATE INDEX IF NOT EXISTS "SelfCheck_weekStart_idx" ON "SelfCheck"("weekStart");
