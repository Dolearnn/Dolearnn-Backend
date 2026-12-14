-- S-6: outages and slow spells, for the status page.
-- SiteHeartbeat has one row, stamped every minute while the server and database work. A gap in it is an outage.
-- Safe to run more than once.

CREATE TABLE IF NOT EXISTS "SiteHeartbeat" (
  "id" TEXT PRIMARY KEY DEFAULT 'default',
  "since" TIMESTAMP(3) NOT NULL,
  "at" TIMESTAMP(3) NOT NULL
);

CREATE TABLE IF NOT EXISTS "SiteIncident" (
  "id" TEXT PRIMARY KEY,
  "kind" TEXT NOT NULL,
  "startedAt" TIMESTAMP(3) NOT NULL,
  "endedAt" TIMESTAMP(3)
);

CREATE INDEX IF NOT EXISTS "SiteIncident_startedAt_idx" ON "SiteIncident" ("startedAt");
