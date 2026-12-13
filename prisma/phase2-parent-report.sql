-- Phase 2, P2-10: the weekly parent report.
-- parentReportsOffAt: when the parent or the student stopped the Sunday report.
-- The index keeps one report, and one link the student shares, per week.
-- Safe to run more than once.

ALTER TABLE "LearnerProfile" ADD COLUMN IF NOT EXISTS "parentReportsOffAt" TIMESTAMP(3);

CREATE UNIQUE INDEX IF NOT EXISTS "MessageSend_one_parent_report_a_week"
  ON "MessageSend"("userId", "kind", "day")
  WHERE "kind" IN ('parent_report', 'parent_share');
