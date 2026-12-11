-- Phase 1 (start charging): plans and limits stored in the database, 30 and
-- 90 day Pro, bank references for manual payments, refunds as reversals.
-- Additive and safe to run more than once.
--
-- Run this BEFORE deploying the backend that uses it:
--   npx prisma db execute --file prisma/phase1-plans.sql --schema prisma/schema.prisma
-- or paste everything below into Neon's SQL Editor.
--
-- If Neon objects to the two ALTER TYPE lines running with the rest, run
-- those two lines on their own first, then the remainder.

ALTER TYPE "PlanProduct" ADD VALUE IF NOT EXISTS 'PRO_3M';
ALTER TYPE "PlanPurchaseStatus" ADD VALUE IF NOT EXISTS 'REVERSAL';

-- What can be bought. Prices are naira; the admin can change them later
-- without a code change.
CREATE TABLE IF NOT EXISTS "Plan" (
  "product"        TEXT PRIMARY KEY,
  "name"           TEXT NOT NULL,
  "price"          INTEGER NOT NULL,
  "days"           INTEGER NOT NULL,
  "active"         BOOLEAN NOT NULL DEFAULT true,
  "sortOrder"      INTEGER NOT NULL DEFAULT 0,
  "foundingPrice"  INTEGER,
  "foundingEndsAt" TIMESTAMP(3),
  "updatedAt"      TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

INSERT INTO "Plan" ("product", "name", "price", "days", "active", "sortOrder", "foundingPrice", "foundingEndsAt") VALUES
  ('PRO_MONTH', 'Pro, 30 days', 7000, 30, true, 1, NULL, NULL),
  ('PRO_3M', 'Pro, 90 days', 20000, 90, true, 2, NULL, NULL),
  -- No longer sold. Learners who already bought one keep it to its end date.
  ('EXAM_PASS', 'Exam Season Pass', 12000, 90, false, 3, 8000, '2026-12-31 23:00:00')
ON CONFLICT ("product") DO NOTHING;

-- One row: the free plan's limits and the subscription rules.
CREATE TABLE IF NOT EXISTS "BillingSettings" (
  "id"                 TEXT PRIMARY KEY DEFAULT 'default',
  "quizzesPerDay"      INTEGER NOT NULL DEFAULT 5,
  "utmePapersPerMonth" INTEGER NOT NULL DEFAULT 1,
  "graceDays"          INTEGER NOT NULL DEFAULT 3,
  -- First class cycle. A plan paid for before this date starts on it.
  "cycleStartsAt"      TIMESTAMP(3),
  "updatedAt"          TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

INSERT INTO "BillingSettings" ("id") VALUES ('default') ON CONFLICT ("id") DO NOTHING;

ALTER TABLE "PlanPurchase" ADD COLUMN IF NOT EXISTS "days" INTEGER;
ALTER TABLE "PlanPurchase" ADD COLUMN IF NOT EXISTS "bankReference" TEXT;
ALTER TABLE "PlanPurchase" ADD COLUMN IF NOT EXISTS "refundedAt" TIMESTAMP(3);
ALTER TABLE "PlanPurchase" ADD COLUMN IF NOT EXISTS "refundReason" TEXT;
ALTER TABLE "PlanPurchase" ADD COLUMN IF NOT EXISTS "reversalOfId" TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS "PlanPurchase_bankReference_key" ON "PlanPurchase" ("bankReference");
CREATE UNIQUE INDEX IF NOT EXISTS "PlanPurchase_reversalOfId_key" ON "PlanPurchase" ("reversalOfId");
