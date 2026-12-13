import { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';

/*
 * What happened after a message: sent, opened (seen in the app, or its button
 * tapped in the email), tapped, and acted: did the thing the message asked for
 * within ACT_WITHIN_HOURS. Acting is read from the learner's own data, so it
 * counts however they got there.
 */
export const ACT_WITHIN_HOURS = 48;

/** The thing each message is for. */
export type Goal = 'PRACTISE' | 'RETAKE' | 'PAY' | 'CLASS' | 'WEEK_CHECK' | 'SIGN_IN' | 'SIGN_UP' | 'OPEN';

const inTime = (column: string) =>
  Prisma.sql`${Prisma.raw(column)} > s."sentAt" AND ${Prisma.raw(column)} <= s."sentAt" + ${`${ACT_WITHIN_HOURS} hours`}::interval`;

/** True when the person behind MessageSend row `s` did the thing. */
export const actedSql = Prisma.sql`(CASE s."goal"
  WHEN 'PRACTISE' THEN EXISTS (SELECT 1 FROM "QuizAttempt" a WHERE a."userId" = s."userId" AND a."status" = 'SUBMITTED' AND ${inTime('a."submittedAt"')})
    OR EXISTS (SELECT 1 FROM "DailyEntry" d WHERE d."userId" = s."userId" AND ${inTime('d."finishedAt"')})
  WHEN 'RETAKE' THEN EXISTS (SELECT 1 FROM "QuizAttempt" a WHERE a."userId" = s."userId" AND a."status" = 'SUBMITTED' AND a."retakeOfAttemptId" IS NOT NULL AND ${inTime('a."submittedAt"')})
  WHEN 'PAY' THEN EXISTS (SELECT 1 FROM "PlanPurchase" p WHERE p."userId" = s."userId" AND p."status" = 'PAID' AND ${inTime('p."paidAt"')})
  WHEN 'CLASS' THEN EXISTS (SELECT 1 FROM "LiveClassAttendance" c WHERE c."userId" = s."userId" AND ${inTime('c."joinedAt"')})
  WHEN 'WEEK_CHECK' THEN EXISTS (SELECT 1 FROM "SelfCheck" w WHERE w."userId" = s."userId" AND ${inTime('w."createdAt"')})
  WHEN 'SIGN_IN' THEN EXISTS (SELECT 1 FROM "AuditLog" l WHERE l."actorUserId" = s."userId" AND l."action" IN ('SIGNED_IN', 'SIGNED_IN_GOOGLE') AND l."outcome" = 'SUCCESS' AND ${inTime('l."createdAt"')})
  WHEN 'SIGN_UP' THEN EXISTS (SELECT 1 FROM "User" n JOIN "Lead" q ON lower(q."email") = lower(n."email") WHERE q."id" = s."leadId" AND ${inTime('n."createdAt"')})
  ELSE s."clickedAt" IS NOT NULL END)`;

/** Really went out: a WhatsApp message counts once an admin has opened it to send. */
export const wentOutSql = Prisma.sql`(s."notificationId" IS NOT NULL OR s."emailed" OR s."whatsappAt" IS NOT NULL)`;

export type Results = { sent: number; opened: number; clicked: number; acted: number };
export const NO_RESULTS: Results = { sent: 0, opened: 0, clicked: 0, acted: 0 };

const totals = Prisma.sql`COUNT(*)::int AS sent,
  COUNT(*) FILTER (WHERE s."openedAt" IS NOT NULL OR s."clickedAt" IS NOT NULL)::int AS opened,
  COUNT(s."clickedAt")::int AS clicked,
  COUNT(*) FILTER (WHERE ${actedSql})::int AS acted`;

/** Automatic messages since a moment, by kind. Staff test accounts are left out. */
export async function resultsByKind(since: Date) {
  const rows = await prisma.$queryRaw<Array<Results & { kind: string }>>(Prisma.sql`
    SELECT s."kind", ${totals}
    FROM "MessageSend" s JOIN "User" u ON u."id" = s."userId"
    WHERE s."broadcastId" IS NULL AND s."sentAt" >= ${since} AND NOT u."isTest" AND ${wentOutSql}
    GROUP BY s."kind"`);
  return new Map(rows.map(({ kind, ...results }) => [kind, results]));
}

export async function resultsByBroadcast(ids: string[]) {
  if (ids.length === 0) return new Map<string, Results>();
  const rows = await prisma.$queryRaw<Array<Results & { broadcastId: string }>>(Prisma.sql`
    SELECT s."broadcastId", ${totals}
    FROM "MessageSend" s
    WHERE s."broadcastId" IN (${Prisma.join(ids)}) AND ${wentOutSql}
    GROUP BY s."broadcastId"`);
  return new Map(rows.map(({ broadcastId, ...results }) => [broadcastId, results]));
}

// ---------------------------------------------------------------------------
// What the learner's side reports
// ---------------------------------------------------------------------------

/** The learner opened their notifications page: everything on it has been seen. */
export async function markSeen(userId: string) {
  await prisma.messageSend.updateMany({
    where: { userId, notificationId: { not: null }, openedAt: null },
    data: { openedAt: new Date() },
  });
}

/** A button was tapped: by message id from an email or WhatsApp, by notification id in the app. */
export async function markClicked(where: { id: string } | { notificationId: string; userId: string }) {
  const now = new Date();
  await prisma.messageSend.updateMany({ where: { ...where, openedAt: null }, data: { openedAt: now } });
  await prisma.messageSend.updateMany({ where: { ...where, clickedAt: null }, data: { clickedAt: now } });
}
