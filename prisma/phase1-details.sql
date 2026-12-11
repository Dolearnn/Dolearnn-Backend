-- Phase 1 (P1-2): the details a learner gives before paying. Additive and
-- safe to run more than once. Run BEFORE deploying the backend that uses it:
-- paste everything below into Neon's SQL Editor.

ALTER TABLE "LearnerProfile" ADD COLUMN IF NOT EXISTS "department" TEXT;
ALTER TABLE "LearnerProfile" ADD COLUMN IF NOT EXISTS "examYear" INTEGER;
ALTER TABLE "LearnerProfile" ADD COLUMN IF NOT EXISTS "school" TEXT;
ALTER TABLE "LearnerProfile" ADD COLUMN IF NOT EXISTS "state" TEXT;
ALTER TABLE "LearnerProfile" ADD COLUMN IF NOT EXISTS "whatsapp" TEXT;
ALTER TABLE "LearnerProfile" ADD COLUMN IF NOT EXISTS "parentWhatsapp" TEXT;
ALTER TABLE "LearnerProfile" ADD COLUMN IF NOT EXISTS "under18" BOOLEAN;
ALTER TABLE "LearnerProfile" ADD COLUMN IF NOT EXISTS "guardianName" TEXT;
ALTER TABLE "LearnerProfile" ADD COLUMN IF NOT EXISTS "guardianConsentAt" TIMESTAMP(3);
ALTER TABLE "LearnerProfile" ADD COLUMN IF NOT EXISTS "checkoutDetailsAt" TIMESTAMP(3);
ALTER TABLE "LearnerProfile" ADD COLUMN IF NOT EXISTS "checkoutPlan" TEXT;
CREATE INDEX IF NOT EXISTS "LearnerProfile_checkoutDetailsAt_idx" ON "LearnerProfile" ("checkoutDetailsAt");
CREATE INDEX IF NOT EXISTS "LearnerProfile_department_idx" ON "LearnerProfile" ("department");

-- Plan names as the launch plan words them (no effect if already renamed).
UPDATE "Plan" SET "name" = 'Pro Monthly' WHERE "product" = 'PRO_MONTH' AND "name" = 'Pro, 30 days';
UPDATE "Plan" SET "name" = 'Pro 3 Months' WHERE "product" = 'PRO_3M' AND "name" = 'Pro, 90 days';
