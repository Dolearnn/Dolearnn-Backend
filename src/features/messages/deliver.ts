import { randomUUID } from 'node:crypto';
import type { Role } from '@prisma/client';
import { env } from '../../config/env';
import { emailReady, sendEmail } from '../../lib/email';
import { prisma } from '../../lib/prisma';
import { messageSent } from '../metrics/events';
import { lagosDay } from '../quiz/quiz.service';
import { unsubscribeLink } from '../reminders/reminders.service';
import type { Goal } from './results';

/*
 * The one place a message leaves from, automatic or written by an admin. Each
 * gets a MessageSend row, and its email button carries that row's id (?m=...),
 * so the Messages page can say who opened it, tapped it and did the thing.
 */
export type Message = { title: string; body: string; cta: string; path: string };
export type Email = Parameters<typeof sendEmail>[0];
export type Person = { id: string; role: Role; email: string; name: string };

const frontend = () => env.FRONTEND_URL.replace(/\/$/, '');

export function escapeHtml(value: string) {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/** `to.id` is a learner's id, or "lead:<id>" for someone with no account yet. */
export function messageEmail(
  to: { id: string; email: string; name: string },
  message: Message,
  reason = 'you have a DoLearnn account',
): Email {
  const firstName = to.name.trim().split(/\s+/)[0] || 'there';
  const link = `${frontend()}${message.path}`;
  const stopLink = unsubscribeLink(to.id);
  return {
    to: to.email,
    subject: message.title,
    text: [`Hi ${firstName},`, '', message.title, message.body, '', `${message.cta}: ${link}`, '', `Stop these emails: ${stopLink}`].join('\n'),
    html: `<div style="background:#f4f8fb;padding:24px 12px;font-family:Arial,Helvetica,sans-serif;color:#1f2937">
  <div style="max-width:480px;margin:0 auto;background:#ffffff;border-radius:16px;padding:28px">
    <p style="margin:0 0 20px;font-size:20px;font-weight:700;color:#044272">DoLearnn</p>
    <p style="margin:0 0 8px;font-size:16px">Hi ${escapeHtml(firstName)},</p>
    <h1 style="margin:0 0 12px;font-size:22px;line-height:1.3;color:#022a49">${escapeHtml(message.title)}</h1>
    <p style="margin:0 0 24px;font-size:16px;line-height:1.6">${escapeHtml(message.body).replaceAll('\n', '<br>')}</p>
    <a href="${link}" style="display:inline-block;background:#044272;color:#ffffff;text-decoration:none;font-weight:700;padding:13px 24px;border-radius:999px">${escapeHtml(message.cta)}</a>
  </div>
  <p style="max-width:480px;margin:16px auto 0;font-size:12px;line-height:1.6;color:#6b7280;text-align:center">
    You get this because ${reason}. <a href="${stopLink}" style="color:#6b7280">Stop these emails</a>
  </p>
</div>`,
  };
}

/** The address a button opens, with the message's id so the tap is counted. */
export function trackedLink(path: string, sendId: string) {
  return `${frontend()}${path}${path.includes('?') ? '&' : '?'}m=${sendId}`;
}

export function withTracking(email: Email, path: string, sendId: string): Email {
  const plain = `${frontend()}${path}`;
  const tracked = trackedLink(path, sendId);
  return {
    ...email,
    text: email.text.replaceAll(`: ${plain}\n`, `: ${tracked}\n`),
    html: email.html?.replaceAll(`href="${plain}"`, `href="${tracked}"`),
  };
}

export async function tryEmail(email: Email) {
  try {
    await sendEmail(email);
    return true;
  } catch (error) {
    console.error('Message email failed:', (error as Error).message);
    return false;
  }
}

/** Sends an automatic message to one learner. The caller has already decided that it may go. */
export async function deliver(
  learner: Person,
  message: Message & { kind: string; goal: Goal; inApp: boolean; email: Email | false },
  now = new Date(),
) {
  const id = randomUUID();
  const note = message.inApp
    ? await prisma.notification.create({
        data: { userId: learner.id, role: learner.role, title: message.title, body: message.body, link: message.path, createdAt: now },
        select: { id: true },
      })
    : null;
  const email = message.email !== false && emailReady() && withTracking(message.email, message.path, id);
  const emailed = email !== false && (await tryEmail(email));
  await prisma.messageSend.create({
    data: {
      id,
      userId: learner.id,
      kind: message.kind,
      goal: message.goal,
      title: message.title,
      body: message.body,
      cta: message.cta,
      link: message.path,
      day: lagosDay(now),
      notificationId: note?.id ?? null,
      emailed,
      emailFailed: email !== false && !emailed,
      sentAt: now,
    },
  });
  if (note || emailed) {
    messageSent({
      user: learner,
      kind: message.kind,
      title: message.title,
      channels: [...(note ? (['in_app'] as const) : []), ...(emailed ? (['email'] as const) : [])],
      link: message.path,
    });
  }
  return { notificationId: note?.id ?? null, emailed };
}
