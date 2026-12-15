-- DoLearnn Admissions: "Tell me when it opens" sign-ups.
-- Additive and safe to run more than once. Run on Neon before pushing the backend.
CREATE TABLE IF NOT EXISTS "AdmWaitlist" (
    "id" TEXT NOT NULL,
    "firstName" TEXT NOT NULL,
    "whatsapp" TEXT NOT NULL,
    "course" TEXT NOT NULL,
    "school" TEXT NOT NULL,
    "userId" TEXT,
    "notifiedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AdmWaitlist_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "AdmWaitlist_whatsapp_key" ON "AdmWaitlist"("whatsapp");
CREATE INDEX IF NOT EXISTS "AdmWaitlist_createdAt_idx" ON "AdmWaitlist"("createdAt");
