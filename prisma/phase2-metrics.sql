-- Phase 2 (P2-1, P2-2): test accounts and sign-up source on the user.
-- Safe to run more than once.
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "isTest" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "signupSource" TEXT;
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "utmSource" TEXT;
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "utmMedium" TEXT;
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "utmCampaign" TEXT;
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "signupReferrer" TEXT;
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "signupLandingPath" TEXT;
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "signupDevice" TEXT;
CREATE INDEX IF NOT EXISTS "User_role_createdAt_idx" ON "User"("role", "createdAt");
-- Addresses at example.com can never receive mail: they are always test accounts.
UPDATE "User" SET "isTest" = true WHERE "email" ILIKE '%@example.com' AND NOT "isTest";
