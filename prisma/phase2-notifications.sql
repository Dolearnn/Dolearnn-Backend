-- Phase 2, P2-7: notifications rebuild.
-- Nudge: one row per reminder sent to a learner. The unique index is the rule
-- "at most one a day". AdminAlert: what the admin bell shows, shared by every
-- admin, with who handled it. Safe to run more than once.

CREATE TABLE IF NOT EXISTS "Nudge" (
  "id"             TEXT PRIMARY KEY,
  "userId"         TEXT NOT NULL REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "day"            TEXT NOT NULL,
  "kind"           TEXT NOT NULL,
  "title"          TEXT NOT NULL,
  "link"           TEXT,
  "notificationId" TEXT,
  "emailed"        BOOLEAN NOT NULL DEFAULT false,
  "sentAt"         TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX IF NOT EXISTS "Nudge_userId_day_key" ON "Nudge"("userId", "day");
CREATE INDEX IF NOT EXISTS "Nudge_kind_sentAt_idx" ON "Nudge"("kind", "sentAt");

CREATE TABLE IF NOT EXISTS "AdminAlert" (
  "id"          TEXT PRIMARY KEY,
  "key"         TEXT NOT NULL,
  "kind"        TEXT NOT NULL,
  "level"       TEXT NOT NULL,
  "title"       TEXT NOT NULL,
  "body"        TEXT NOT NULL,
  "link"        TEXT,
  "createdAt"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "handledAt"   TIMESTAMP(3),
  "handledById" TEXT REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  "resolvedAt"  TIMESTAMP(3)
);

CREATE UNIQUE INDEX IF NOT EXISTS "AdminAlert_live_key" ON "AdminAlert"("key") WHERE "resolvedAt" IS NULL;
CREATE INDEX IF NOT EXISTS "AdminAlert_level_createdAt_idx" ON "AdminAlert"("level", "createdAt");
