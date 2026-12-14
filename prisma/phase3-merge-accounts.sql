-- Phase 3, P3-5: a duplicate account points at the account it was merged into.
-- The old row stays, so its email still signs in and nothing is lost.
-- Safe to run more than once.

ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "mergedIntoId" TEXT;

ALTER TABLE "User"
  DROP CONSTRAINT IF EXISTS "User_mergedIntoId_fkey",
  ADD CONSTRAINT "User_mergedIntoId_fkey" FOREIGN KEY ("mergedIntoId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE INDEX IF NOT EXISTS "User_mergedIntoId_idx" ON "User"("mergedIntoId");
