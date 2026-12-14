-- M-1: the "Why Pro" screen. One row per learner and moment, so each moment is shown once.
-- Safe to run more than once.

CREATE TABLE IF NOT EXISTS "WhyProMoment" (
  "userId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "moment" TEXT NOT NULL,
  "shownAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "clickedAt" TIMESTAMP(3),
  "clicked" TEXT,
  PRIMARY KEY ("userId", "moment")
);
