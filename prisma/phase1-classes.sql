-- Phase 1, P1-7 to P1-9: live classes on Google Meet.
-- One row per class (a dated meeting), and one attendance row per learner who
-- pressed Join. Safe to run more than once.

CREATE TABLE IF NOT EXISTS "LiveClass" (
  "id"               TEXT PRIMARY KEY,
  -- MATHS, ENGLISH, DEPARTMENT or MOCK_REVIEW
  "kind"             TEXT NOT NULL,
  -- SCIENCE, ARTS or COMMERCIAL for a department class; empty for the others
  "department"       TEXT,
  "subjectName"      TEXT NOT NULL,
  "topic"            TEXT,
  "startsAt"         TIMESTAMP(3) NOT NULL,
  "durationMins"     INTEGER NOT NULL DEFAULT 60,
  "teacherId"        TEXT REFERENCES "TeacherProfile"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  "meetLink"         TEXT,
  "published"        BOOLEAN NOT NULL DEFAULT false,
  "cancelledAt"      TIMESTAMP(3),
  "recordingUrl"     TEXT,
  "notesUrl"         TEXT,
  "notes"            TEXT,
  "recordingAddedAt" TIMESTAMP(3),
  "reminderSentAt"   TIMESTAMP(3),
  "missedSentAt"     TIMESTAMP(3),
  "createdAt"        TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"        TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS "LiveClass_startsAt_idx" ON "LiveClass"("startsAt");
CREATE INDEX IF NOT EXISTS "LiveClass_department_startsAt_idx" ON "LiveClass"("department", "startsAt");
CREATE INDEX IF NOT EXISTS "LiveClass_teacherId_startsAt_idx" ON "LiveClass"("teacherId", "startsAt");

CREATE TABLE IF NOT EXISTS "LiveClassAttendance" (
  "id"       TEXT PRIMARY KEY,
  "classId"  TEXT NOT NULL REFERENCES "LiveClass"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "userId"   TEXT NOT NULL REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "joinedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX IF NOT EXISTS "LiveClassAttendance_classId_userId_key" ON "LiveClassAttendance"("classId", "userId");
CREATE INDEX IF NOT EXISTS "LiveClassAttendance_userId_idx" ON "LiveClassAttendance"("userId");
