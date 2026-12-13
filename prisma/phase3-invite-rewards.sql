-- Phase 3, P3-3: free days of Pro from invites. Kept apart from PlanPurchase, so nothing here counts as money.
-- friendId is set when the days were earned by a friend's payment. It is unique, so a friend can only ever earn them once.
-- Safe to run more than once.

CREATE TABLE IF NOT EXISTS "ProBonus" (
  "id" TEXT PRIMARY KEY,
  "userId" TEXT NOT NULL,
  "friendId" TEXT,
  "days" INTEGER NOT NULL,
  "startsAt" TIMESTAMP(3) NOT NULL,
  "endsAt" TIMESTAMP(3) NOT NULL,
  "cancelledAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX IF NOT EXISTS "ProBonus_friendId_key" ON "ProBonus"("friendId");
CREATE INDEX IF NOT EXISTS "ProBonus_userId_endsAt_idx" ON "ProBonus"("userId", "endsAt");

ALTER TABLE "ProBonus" DROP CONSTRAINT IF EXISTS "ProBonus_userId_fkey",
  ADD CONSTRAINT "ProBonus_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
