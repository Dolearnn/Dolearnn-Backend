-- Phase 2, P2-8: the Messages page.
-- Broadcast: a message an admin wrote for one student or a group.
-- MessageSend: one row per message per person, automatic ones included, with
-- what happened to it. The index on (userId, day) is the rule "at most one
-- admin message a day". AutoMessage: the on/off switch and edited wording of
-- an automatic message. Safe to run more than once.

CREATE TABLE IF NOT EXISTS "Broadcast" (
  "id"             TEXT PRIMARY KEY,
  "audience"       JSONB NOT NULL,
  "audienceLabel"  TEXT NOT NULL,
  "channels"       TEXT[] NOT NULL,
  "title"          TEXT NOT NULL,
  "body"           TEXT NOT NULL,
  "cta"            TEXT NOT NULL,
  "destination"    TEXT NOT NULL,
  "status"         TEXT NOT NULL,
  "scheduledAt"    TIMESTAMP(3) NOT NULL,
  "finishedAt"     TIMESTAMP(3),
  "createdById"    TEXT REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  "createdAt"      TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS "Broadcast_status_scheduledAt_idx" ON "Broadcast"("status", "scheduledAt");

CREATE TABLE IF NOT EXISTS "MessageSend" (
  "id"             TEXT PRIMARY KEY,
  "broadcastId"    TEXT REFERENCES "Broadcast"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "userId"         TEXT REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "leadId"         TEXT REFERENCES "Lead"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "kind"           TEXT NOT NULL,
  "goal"           TEXT NOT NULL,
  "title"          TEXT NOT NULL,
  "body"           TEXT NOT NULL,
  "cta"            TEXT NOT NULL,
  "link"           TEXT NOT NULL,
  "day"            TEXT NOT NULL,
  "notificationId" TEXT,
  "emailed"        BOOLEAN NOT NULL DEFAULT false,
  "emailFailed"    BOOLEAN NOT NULL DEFAULT false,
  "whatsappAt"     TIMESTAMP(3),
  "sentAt"         TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "openedAt"       TIMESTAMP(3),
  "clickedAt"      TIMESTAMP(3)
);

CREATE UNIQUE INDEX IF NOT EXISTS "MessageSend_broadcastId_userId_key" ON "MessageSend"("broadcastId", "userId");
CREATE UNIQUE INDEX IF NOT EXISTS "MessageSend_broadcastId_leadId_key" ON "MessageSend"("broadcastId", "leadId");
CREATE UNIQUE INDEX IF NOT EXISTS "MessageSend_one_a_day_user" ON "MessageSend"("userId", "day") WHERE "broadcastId" IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS "MessageSend_one_a_day_lead" ON "MessageSend"("leadId", "day") WHERE "broadcastId" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "MessageSend_kind_sentAt_idx" ON "MessageSend"("kind", "sentAt");
CREATE INDEX IF NOT EXISTS "MessageSend_userId_sentAt_idx" ON "MessageSend"("userId", "sentAt");
CREATE INDEX IF NOT EXISTS "MessageSend_notificationId_idx" ON "MessageSend"("notificationId");

CREATE TABLE IF NOT EXISTS "AutoMessage" (
  "kind"        TEXT PRIMARY KEY,
  "enabled"     BOOLEAN NOT NULL DEFAULT true,
  "title"       TEXT,
  "body"        TEXT,
  "cta"         TEXT,
  "updatedAt"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedById" TEXT REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

ALTER TABLE "Lead" ADD COLUMN IF NOT EXISTS "emailOff" BOOLEAN NOT NULL DEFAULT false;
