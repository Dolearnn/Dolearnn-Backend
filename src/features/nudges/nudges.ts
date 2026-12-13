import type { Role } from '@prisma/client';
import { env } from '../../config/env';
import type { sendEmail } from '../../lib/email';
import { prisma } from '../../lib/prisma';
import { goalOf, isAutoOn, worded } from '../messages/auto';
import { deliver, messageEmail, type Message } from '../messages/deliver';
import { lagosDay } from '../quiz/quiz.service';

/*
 * The calm rules, in one place. Every reminder to a learner goes through
 * sendNudge, which sends nothing
 *   - between 9 pm and 7 am, Nigerian time, or
 *   - when the learner has already had one that day. The database holds one
 *     Nudge per learner per day, so this is true even with two servers.
 * Class messages and receipts (welcome, payment) are not nudges and do not
 * use up the day. Who gets what is decided by the callers; an admin can turn
 * a kind off or reword it (messages/auto.ts).
 */
const QUIET_FROM_HOUR = 21;
const QUIET_UNTIL_HOUR = 7;

export function lagosHour(now: Date) {
  return new Date(now.getTime() + 60 * 60 * 1000).getUTCHours();
}

export function isQuietHour(now: Date) {
  const hour = lagosHour(now);
  return hour >= QUIET_FROM_HOUR || hour < QUIET_UNTIL_HOUR;
}

export type Learner = { id: string; role: Role; email: string; name: string; emailRemindersOff: boolean };

export type Nudge = Message & {
  /** first_check, mission, comeback, renewal_today...: which message it was. */
  kind: string;
  /** Leave out to email the standard layout; false for in-app only. */
  email?: Parameters<typeof sendEmail>[0] | false;
  /** What the admin's own wording may mention: { topic: 'Algebra' }. */
  vars?: Record<string, string>;
  /** False when only the email makes sense. */
  inApp?: boolean;
  /** False for messages that should not push back the next study reminder. */
  spacing?: boolean;
};

/** Whether this learner can have reminder emails at all. */
export function emailsAllowed(learner: Pick<Learner, 'emailRemindersOff'>) {
  return env.REMINDER_EMAILS_ENABLED && !learner.emailRemindersOff;
}

/** Sends one nudge, unless the calm rules say no. */
export async function sendNudge(learner: Learner, nudge: Nudge, now = new Date()) {
  try {
    return await claimAndSend(learner, nudge, now);
  } catch (error) {
    // Most likely an account deleted a moment ago: the others still get theirs.
    console.error('Message failed:', (error as Error).message);
    return none;
  }
}

const none = { sent: false, emailed: false };

async function claimAndSend(learner: Learner, nudge: Nudge, now: Date) {
  if (isQuietHour(now)) return none;
  const byEmail = nudge.email !== false && emailsAllowed(learner);
  const inApp = nudge.inApp !== false;
  if (!byEmail && !inApp) return none;
  if (!(await isAutoOn(nudge.kind))) return none;
  const { message, edited } = await worded(nudge.kind, learner, nudge, nudge.vars);

  // Claimed first: a restart or a second server then finds the day taken.
  const day = lagosDay(now);
  const claimed = await prisma.nudge.createMany({
    data: [{ userId: learner.id, day, kind: nudge.kind, title: message.title, link: nudge.path, sentAt: now }],
    skipDuplicates: true,
  });
  if (claimed.count === 0) return none;
  if (nudge.spacing !== false) {
    await prisma.user.updateMany({ where: { id: learner.id }, data: { lastReminderAt: now } });
  }

  const { notificationId, emailed } = await deliver(
    learner,
    {
      kind: nudge.kind,
      goal: goalOf(nudge.kind),
      title: message.title,
      body: message.body,
      cta: message.cta,
      path: message.path,
      inApp,
      // A letter written for this message, unless an admin changed the words.
      email: byEmail && ((!edited && nudge.email) || messageEmail(learner, message)),
    },
    now,
  );
  await prisma.nudge.updateMany({ where: { userId: learner.id, day }, data: { notificationId, emailed } });
  return { sent: Boolean(notificationId) || emailed, emailed };
}

/** Day 0: the receipt for signing up. Not a nudge, so it goes at any hour. */
export async function sendWelcome(user: Omit<Learner, 'emailRemindersOff'>) {
  if (!(await isAutoOn('welcome'))) return;
  const { message } = await worded('welcome', user, {
    title: 'Welcome to DoLearnn',
    body: 'Find your weak topics in about 3 minutes. Answer 10 questions and we will show you what to fix first.',
    cta: 'Start my 10 questions',
    path: '/student',
  });
  await deliver(user, { ...message, kind: 'welcome', goal: goalOf('welcome'), inApp: true, email: messageEmail(user, message) });
}
