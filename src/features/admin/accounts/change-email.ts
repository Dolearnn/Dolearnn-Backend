import { AccountStatus } from '@prisma/client';
import { randomUUID } from 'crypto';
import { env } from '../../../config/env';
import { sendEmail } from '../../../lib/email';
import { normalizeEmail, suggestEmail } from '../../../lib/email-address';
import { AppError } from '../../../lib/http';
import { prisma } from '../../../lib/prisma';
import { AuditCategory, recordActivity, type AuditActor } from '../../audit/audit.service';
import { LEARNER_ROLES } from '../../metrics/learners';
import { createNotification } from '../../notifications/notification.service';

/*
 * A learner who signed up with a mistyped address (ada@gmil.com) never gets an
 * email from us and cannot reset their password. An admin puts it right here.
 */
async function learnerAccount(userId: string) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, name: true, email: true, role: true, status: true },
  });
  if (!user || !LEARNER_ROLES.some((role) => role === user.role)) throw new AppError(404, 'That student account was not found.');
  if (user.status !== AccountStatus.ACTIVE) throw new AppError(409, 'This account is not active.');
  return user;
}

export async function emailToFix(userId: string) {
  const { name, email } = await learnerAccount(userId);
  return { name, email, suggestion: suggestEmail(email) };
}

export async function changeEmail(admin: AuditActor, userId: string, input: string) {
  const user = await learnerAccount(userId);
  const email = normalizeEmail(input);
  if (email === user.email) throw new AppError(400, 'That is already the email on this account.');

  await prisma.$transaction(async (db) => {
    const holder = await db.user.findUnique({ where: { email }, select: { id: true, mergedIntoId: true } });
    if (holder && holder.mergedIntoId !== userId) {
      throw new AppError(409, 'Another account uses this email. If it is the same student, merge the two accounts instead.', 'EMAIL_TAKEN');
    }
    // The address of an account already merged into this one: the two change places.
    if (holder) await db.user.update({ where: { id: holder.id }, data: { email: `${randomUUID()}@swap.invalid` } });
    await db.user.update({ where: { id: userId }, data: { email, failedSignIns: 0 } });
    if (holder) await db.user.update({ where: { id: holder.id }, data: { email: user.email } });
  });

  recordActivity({
    actor: admin,
    action: 'EMAIL_CORRECTED',
    entityType: 'USER',
    entityId: userId,
    category: AuditCategory.ADMIN,
    summary: `Corrected the email of ${user.name}`,
    metadata: { from: user.email, to: email },
  });
  await createNotification({
    userId,
    role: user.role,
    title: 'Your email has been corrected',
    body: `You now sign in with ${email}. Your password is the same. If this is not your email, please write to us.`,
    link: '/student/profile',
  }).catch((error) => console.error('Could not announce the new email:', (error as Error).message));

  const firstName = user.name.trim().split(/\s+/)[0];
  const link = `${env.FRONTEND_URL.replace(/\/$/, '')}/login`;
  const emailed = await sendEmail({
    to: email,
    subject: 'Your DoLearnn email is now correct',
    text: `Hi ${firstName}, we corrected the email on your DoLearnn account. Sign in with this address and the password you already have: ${link}`,
    html: `<p>Hi ${escapeHtml(firstName)},</p><p>We corrected the email on your DoLearnn account. Sign in with this address and the password you already have.</p><p><a href="${link}">Sign in</a></p><p>If you do not have a DoLearnn account, you can ignore this email.</p>`,
  }).then(
    () => true,
    (error) => {
      console.error('The email about the corrected address failed:', (error as Error).message);
      return false;
    },
  );
  return { email, emailed };
}

const escapeHtml = (text: string) =>
  text.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);
