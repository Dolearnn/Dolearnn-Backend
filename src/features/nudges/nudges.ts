import type { Role } from '@prisma/client';
import { env } from '../../config/env';
import { sendEmail } from '../../lib/email';
import { prisma } from '../../lib/prisma';
import { messageSent } from '../metrics/events';
import { lagosDay } from '../quiz/quiz.service';
import { unsubscribeLink } from '../reminders/reminders.service';

/*
 * The calm rules, in one place. Every reminder to a learner goes through
 * sendNudge, which sends nothing
 *   - between 9 pm and 7 am, Nigerian time, or
 *   - when the learner has already had one that day. The database holds one
 *     Nudge per learner per day, so this is true even with two servers.
 * Class messages and receipts (welcome, payment) are not nudges and do not
 * use up the day. Who gets what is decided by the callers.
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

type Message = { title: string; body: string; cta: string; path: string };

export type Nudge = Message & {
  /** first_check, mission, comeback, renewal_today...: which message it was. */
  kind: string;
  /** Leave out to email the standard layout; false for in-app only. */
  email?: Parameters<typeof sendEmail>[0] | false;
  /** False when only the email makes sense. */
  inApp?: boolean;
  /** False for messages that should not push back the next study reminder. */
  spacing?: boolean;
};

function escapeHtml(value: string) {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function messageEmail(user: { id: string; email: string; name: string }, message: Message) {
  const firstName = user.name.trim().split(/\s+/)[0] || 'there';
  const link = `${env.FRONTEND_URL.replace(/\/$/, '')}${message.path}`;
  const stopLink = unsubscribeLink(user.id);
  return {
    to: user.email,
    subject: message.title,
    text: [`Hi ${firstName},`, '', message.title, message.body, '', `${message.cta}: ${link}`, '', `Stop these reminders: ${stopLink}`].join('\n'),
    html: `<div style="background:#f4f8fb;padding:24px 12px;font-family:Arial,Helvetica,sans-serif;color:#1f2937">
  <div style="max-width:480px;margin:0 auto;background:#ffffff;border-radius:16px;padding:28px">
    <p style="margin:0 0 20px;font-size:20px;font-weight:700;color:#044272">DoLearnn</p>
    <p style="margin:0 0 8px;font-size:16px">Hi ${escapeHtml(firstName)},</p>
    <h1 style="margin:0 0 12px;font-size:22px;line-height:1.3;color:#022a49">${escapeHtml(message.title)}</h1>
    <p style="margin:0 0 24px;font-size:16px;line-height:1.6">${escapeHtml(message.body)}</p>
    <a href="${link}" style="display:inline-block;background:#044272;color:#ffffff;text-decoration:none;font-weight:700;padding:13px 24px;border-radius:999px">${escapeHtml(message.cta)}</a>
  </div>
  <p style="max-width:480px;margin:16px auto 0;font-size:12px;line-height:1.6;color:#6b7280;text-align:center">
    You get this because you have a DoLearnn account. <a href="${stopLink}" style="color:#6b7280">Stop these reminders</a>
  </p>
</div>`,
  };
}

/** Whether this learner can have reminder emails at all. */
export function emailsAllowed(learner: Pick<Learner, 'emailRemindersOff'>) {
  return env.REMINDER_EMAILS_ENABLED && !learner.emailRemindersOff;
}

async function tryEmail(message: Parameters<typeof sendEmail>[0]) {
  try {
    await sendEmail(message);
    return true;
  } catch (error) {
    console.error('Message email failed:', (error as Error).message);
    return false;
  }
}

/** Sends one nudge, unless the calm rules say no. */
export async function sendNudge(learner: Learner, nudge: Nudge, now = new Date()) {
  const none = { sent: false, emailed: false };
  if (isQuietHour(now)) return none;
  const byEmail = nudge.email !== false && emailsAllowed(learner);
  const inApp = nudge.inApp !== false;
  if (!byEmail && !inApp) return none;

  // Claimed first: a restart or a second server then finds the day taken.
  const day = lagosDay(now);
  const claimed = await prisma.nudge.createMany({
    data: [{ userId: learner.id, day, kind: nudge.kind, title: nudge.title, link: nudge.path, sentAt: now }],
    skipDuplicates: true,
  });
  if (claimed.count === 0) return none;
  if (nudge.spacing !== false) {
    await prisma.user.updateMany({ where: { id: learner.id }, data: { lastReminderAt: now } });
  }

  const note = inApp
    ? await prisma.notification.create({
        data: { userId: learner.id, role: learner.role, title: nudge.title, body: nudge.body, link: nudge.path, createdAt: now },
        select: { id: true },
      })
    : null;
  const emailed = byEmail && (await tryEmail(nudge.email || messageEmail(learner, nudge)));
  await prisma.nudge.updateMany({
    where: { userId: learner.id, day },
    data: { notificationId: note?.id ?? null, emailed },
  });

  messageSent({
    user: learner,
    kind: nudge.kind,
    title: nudge.title,
    channels: [...(note ? (['in_app'] as const) : []), ...(emailed ? (['email'] as const) : [])],
    link: nudge.path,
  });
  return { sent: Boolean(note) || emailed, emailed };
}

/** Day 0: the receipt for signing up. Not a nudge, so it goes at any hour. */
export async function sendWelcome(user: Omit<Learner, 'emailRemindersOff'>) {
  const message = {
    title: 'Welcome to DoLearnn',
    body: 'Find your weak topics in about 3 minutes. Answer 10 questions and we will show you what to fix first.',
    cta: 'Start my 10 questions',
    path: '/student',
  };
  await prisma.notification.create({
    data: { userId: user.id, role: user.role, title: message.title, body: message.body, link: message.path },
  });
  const emailed = await tryEmail(messageEmail(user, message));
  messageSent({ user, kind: 'welcome', title: message.title, channels: emailed ? ['in_app', 'email'] : ['in_app'], link: message.path });
}
