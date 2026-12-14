import bcrypt from 'bcryptjs';
import jwt, { type SignOptions } from 'jsonwebtoken';
import { AccountStatus, AuthProvider, Prisma, Role, type User } from '@prisma/client';
import { OAuth2Client } from 'google-auth-library';
import { env } from '../../config/env';
import { AppError } from '../../lib/http';
import { normalizeEmail } from '../../lib/email-address';
import { prisma } from '../../lib/prisma';
import { sendEmail } from '../../lib/email';
import { refreshAlertsSoon } from '../alerts/alerts.service';
import { sendWelcome } from '../nudges/nudges';
import { announceWelcomeDays, welcomeDays } from '../billing/pro-bonus';
import { inviterId } from '../invites/invites.service';
import { signupFields } from '../metrics/signup-source';
import { findAccount } from './find-account';
import type {
  ChangePasswordInput,
  ForgotPasswordInput,
  GoogleAuthInput,
  LoginInput,
  RegisterInput,
  ResetPasswordInput,
} from './auth.schemas';

const googleClient = new OAuth2Client();

// bcrypt work factor. 10 (~60-100ms) is the accepted baseline and keeps login /
// registration snappy on shared-CPU hosting; 12 was ~4x slower per hash.
const BCRYPT_ROUNDS = 10;
// Wrong passwords in a row before the admins are told a learner is stuck.
export const LOCKOUT_ALERT_AFTER = 3;

/** Sign-up must never fail or wait because a message could not be sent. */
function welcome(user: User) {
  if (user.referredById) void announceWelcomeDays(user);
  void sendWelcome(user).catch((error) => console.error('Could not send the welcome:', (error as Error).message));
}


function jwtSecret() {
  if (!env.JWT_SECRET) {
    throw new AppError(500, 'JWT_SECRET is not configured');
  }
  return env.JWT_SECRET;
}

function signToken(user: Pick<User, 'id' | 'email' | 'role' | 'tokenVersion'>) {
  const options: SignOptions = {
    expiresIn: env.JWT_EXPIRES_IN as SignOptions['expiresIn'],
  };
  return jwt.sign(
    {
      email: user.email,
      role: user.role,
      tokenVersion: user.tokenVersion,
    },
    jwtSecret(),
    {
      ...options,
      subject: user.id,
    },
  );
}

type ResetPasswordPayload = {
  purpose: 'reset-password';
  email: string;
  state: string;
};

function resetPasswordLink(token: string) {
  return `${env.FRONTEND_URL.replace(/\/$/, '')}/reset-password?token=${encodeURIComponent(token)}`;
}

// The token carries the account's updatedAt, so it stops working as soon as
// the password is set (or the account changes): every link is single-use.
function signResetPasswordToken(
  user: Pick<User, 'id' | 'email' | 'updatedAt'>,
  expiresIn: SignOptions['expiresIn'] = `${env.RESET_PASSWORD_EXPIRES_IN_MINUTES}m`,
) {
  return jwt.sign(
    {
      purpose: 'reset-password',
      email: user.email,
      state: user.updatedAt.toISOString(),
    } satisfies ResetPasswordPayload,
    jwtSecret(),
    {
      subject: user.id,
      expiresIn,
    },
  );
}

/**
 * A single-use link that lets someone choose their own password, e.g. a new
 * tutor accepting an invite. Uses the reset-password page and checks.
 */
export function passwordSetupLink(
  user: Pick<User, 'id' | 'email' | 'updatedAt'>,
  expiresIn: SignOptions['expiresIn'],
) {
  return resetPasswordLink(signResetPasswordToken(user, expiresIn));
}

function verifyResetPasswordToken(token: string) {
  let decoded: string | jwt.JwtPayload;

  try {
    decoded = jwt.verify(token, jwtSecret());
  } catch {
    throw new AppError(401, 'This reset link is invalid or has expired', 'RESET_LINK_INVALID');
  }

  if (
    typeof decoded === 'string' ||
    decoded.purpose !== 'reset-password' ||
    !decoded.sub ||
    !decoded.email
  ) {
    throw new AppError(401, 'This reset link is invalid or has expired', 'RESET_LINK_INVALID');
  }

  return {
    userId: decoded.sub,
    email: decoded.email,
    state: String(decoded.state ?? ''),
  };
}

function publicUser(user: Pick<User, 'id' | 'email' | 'name' | 'role' | 'status' | 'authProvider' | 'mustChangePassword'>) {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    status: user.status,
    authProvider: user.authProvider,
    mustChangePassword: user.mustChangePassword,
  };
}

function authResponse(user: User) {
  return {
    user: publicUser(user),
    token: signToken(user),
  };
}

function assertActive(user: Pick<User, 'status'>) {
  if (user.status !== AccountStatus.ACTIVE) {
    throw new AppError(403, 'This account is not active');
  }
}

// The sign-up form offers "Log in instead" and "Reset password" for this code.
function emailTaken() {
  return new AppError(409, 'An account already exists for this email', 'EMAIL_TAKEN');
}

export async function registerAccount(input: RegisterInput) {
  const email = normalizeEmail(input.email);
  const existing = await prisma.user.findUnique({ where: { email } });
  if (existing) {
    throw emailTaken();
  }

  const passwordHash = await bcrypt.hash(input.password, BCRYPT_ROUNDS);
  const name = input.name.trim();
  const whatsapp = input.whatsapp?.trim() || null;

  // One account type: the learner. The account profile holds billing/contact
  // details; the tutoring profile is created when the learner first needs it.
  const referredById = await inviterId(input.source?.ref);
  const user = await prisma.$transaction(async (tx) => {
    const created = await tx.user
      .create({
        data: {
          email,
          name,
          passwordHash,
          authProvider: AuthProvider.EMAIL,
          role: Role.STUDENT,
          ...signupFields(email, input.source),
          referredById,
          ...(referredById ? { proBonuses: welcomeDays() } : {}),
          learnerProfile: { create: {} },
          parentProfile: { create: { whatsapp } },
        },
      })
      .catch((error) => {
        // Two sign-ups for one email at the same moment (a double tap): the
        // second gets the same answer as any other existing email.
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
          throw emailTaken();
        }
        throw error;
      });

    return created;
  });

  welcome(user);
  return authResponse(user);
}

export async function loginWithPassword(input: LoginInput) {
  const email = normalizeEmail(input.email);
  const user = await findAccount({ email });
  if (!user || !user.passwordHash) {
    throw new AppError(401, 'Invalid email or password');
  }

  assertActive(user);

  const passwordOk = await bcrypt.compare(input.password, user.passwordHash);
  if (!passwordOk) {
    await recordFailedSignIn(user);
    throw new AppError(401, 'Invalid email or password');
  }

  if (user.failedSignIns > 0) await clearFailedSignIns(user.id);
  return authResponse(user);
}

// Raw SQL on purpose: a normal update would move `updatedAt`, which would
// cancel a reset link the learner has just asked for.
async function recordFailedSignIn(user: Pick<User, 'id' | 'name' | 'email'>) {
  const rows = await prisma.$queryRaw<{ failedSignIns: number }[]>`
    UPDATE "User" SET "failedSignIns" = "failedSignIns" + 1 WHERE "id" = ${user.id}
    RETURNING "failedSignIns"
  `;
  // Told once per run of failures, on the third, not on every one after it.
  if (rows[0]?.failedSignIns !== LOCKOUT_ALERT_AFTER) return;

  refreshAlertsSoon();
}

async function clearFailedSignIns(userId: string) {
  await prisma.$executeRaw`UPDATE "User" SET "failedSignIns" = 0 WHERE "id" = ${userId}`;
}

async function verifyGoogleIdToken(input: GoogleAuthInput) {
  if (!env.GOOGLE_CLIENT_ID) {
    throw new AppError(500, 'GOOGLE_CLIENT_ID is not configured');
  }

  const ticket = await googleClient.verifyIdToken({
    idToken: input.idToken,
    audience: env.GOOGLE_CLIENT_ID,
  });
  const payload = ticket.getPayload();

  if (!payload?.sub || !payload.email || !payload.email_verified) {
    throw new AppError(401, 'Google account could not be verified');
  }

  return {
    googleId: payload.sub,
    email: normalizeEmail(payload.email),
    name: payload.name?.trim() || payload.email.split('@')[0],
  };
}

function nextAuthProvider(user: Pick<User, 'passwordHash'>) {
  return user.passwordHash ? AuthProvider.BOTH : AuthProvider.GOOGLE;
}

export async function loginOrRegisterWithGoogle(input: GoogleAuthInput) {
  const googleUser = await verifyGoogleIdToken(input);
  const userWithGoogleId = await findAccount({ googleId: googleUser.googleId });

  if (userWithGoogleId) {
    assertActive(userWithGoogleId);
    return authResponse(userWithGoogleId);
  }

  const account = await findAccount({ email: googleUser.email });
  const existingByEmail =
    account && (await prisma.user.findUnique({ where: { id: account.id }, include: { teacherProfile: true, parentProfile: true } }));

  if (!existingByEmail) {
    const referredById = await inviterId(input.source?.ref);
    const user = await prisma.$transaction(async (tx) => {
      const created = await tx.user.create({
        data: {
          email: googleUser.email,
          name: googleUser.name,
          googleId: googleUser.googleId,
          authProvider: AuthProvider.GOOGLE,
          role: Role.STUDENT,
          ...signupFields(googleUser.email, input.source),
          referredById,
          ...(referredById ? { proBonuses: welcomeDays() } : {}),
          learnerProfile: { create: {} },
          parentProfile: { create: {} },
        },
      });

      return created;
    });
    welcome(user);
    return authResponse(user);
  }

  assertActive(existingByEmail);

  if (existingByEmail.role === Role.TEACHER && !existingByEmail.teacherProfile) {
    throw new AppError(403, 'Teacher account must be created by admin first');
  }

  // A merged account can have a Google sign-in of its own already; this address then leads to it without replacing it.
  if (existingByEmail.googleId && existingByEmail.email !== googleUser.email) return authResponse(existingByEmail);

  const updated = await prisma.user.update({
    where: { id: existingByEmail.id },
    data: {
      googleId: googleUser.googleId,
      authProvider: nextAuthProvider(existingByEmail),
      name: existingByEmail.name || googleUser.name,
    },
  });

  return authResponse(updated);
}

export async function currentUser(userId: string) {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) {
    throw new AppError(401, 'User no longer exists');
  }
  assertActive(user);
  return publicUser(user);
}

export async function logoutUser(userId: string) {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) return;

  await prisma.user.update({
    where: { id: userId },
    data: {
      tokenVersion: { increment: 1 },
    },
  });
}

export async function changePassword(userId: string, input: ChangePasswordInput) {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user || !user.passwordHash) {
    throw new AppError(401, 'User no longer exists');
  }

  assertActive(user);

  const currentPasswordOk = await bcrypt.compare(
    input.currentPassword,
    user.passwordHash,
  );
  if (!currentPasswordOk) {
    throw new AppError(401, 'Current password is incorrect');
  }

  const passwordHash = await bcrypt.hash(input.newPassword, BCRYPT_ROUNDS);
  const updated = await prisma.user.update({
    where: { id: user.id },
    data: {
      passwordHash,
      tokenVersion: { increment: 1 },
      mustChangePassword: false,
    },
  });

  return authResponse(updated);
}

export async function forgotPassword(input: ForgotPasswordInput) {
  const user = await findAccount({ email: normalizeEmail(input.email) });

  if (!user || user.status !== AccountStatus.ACTIVE) {
    return;
  }

  await emailResetLink(user);
}

/** Emails a fresh reset link. Returns the link, or null if the email failed. */
async function emailResetLink(user: Pick<User, 'id' | 'email' | 'updatedAt'>) {
  const link = resetPasswordLink(signResetPasswordToken(user));

  try {
    await sendEmail({
      to: user.email,
      subject: 'Reset your DoLearnn password',
      text: `We received a request to reset your DoLearnn password. Open this link within ${env.RESET_PASSWORD_EXPIRES_IN_MINUTES} minutes: ${link}`,
      html: `<p>We received a request to reset your DoLearnn password.</p><p><a href="${link}">Reset your password</a></p><p>This link expires in ${env.RESET_PASSWORD_EXPIRES_IN_MINUTES} minutes.</p>`,
    });
    return link;
  } catch (error) {
    // Log it, but answer exactly as for an unknown address so the endpoint
    // never reveals which emails have accounts.
    console.error('Password reset email failed:', (error as Error).message);
    return null;
  }
}

/** A phone number as wa.me wants it: digits only, with Nigeria's code for local numbers. */
export function whatsappDigits(raw: string | null | undefined) {
  const digits = (raw ?? '').replace(/\D/g, '');
  if (digits.length < 10) return null;
  if (digits.startsWith('0') && digits.length === 11) return `234${digits.slice(1)}`;
  if (digits.length === 10) return `234${digits}`;
  return digits;
}

/**
 * An admin helping a learner who is locked out: emails them a reset link and,
 * when the learner gave a WhatsApp number, returns a ready-to-send WhatsApp
 * message with the same link for the admin to open.
 */
export async function sendResetLinkAsAdmin(userId: string) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    include: { parentProfile: { select: { whatsapp: true } } },
  });
  if (!user) throw new AppError(404, 'Account not found');
  assertActive(user);

  const emailed = (await emailResetLink(user)) !== null;
  const phone = whatsappDigits(user.parentProfile?.whatsapp);
  const firstName = user.name.trim().split(/\s+/)[0];
  // A second link, so the one in the email is not the one shown to the admin's phone.
  const link = resetPasswordLink(signResetPasswordToken(user));
  const message = `Hi ${firstName}, this is DoLearnn. Having trouble signing in? Use this link to choose a new password. It works for ${env.RESET_PASSWORD_EXPIRES_IN_MINUTES} minutes: ${link}`;

  return {
    name: user.name,
    emailed,
    whatsappUrl: phone ? `https://wa.me/${phone}?text=${encodeURIComponent(message)}` : null,
  };
}

export async function resetPassword(input: ResetPasswordInput) {
  const payload = verifyResetPasswordToken(input.token);
  const user = await prisma.user.findUnique({ where: { id: payload.userId } });

  if (!user || normalizeEmail(user.email) !== normalizeEmail(payload.email)) {
    throw new AppError(401, 'This reset link is invalid or has expired', 'RESET_LINK_INVALID');
  }

  if (user.updatedAt.toISOString() !== payload.state) {
    throw new AppError(401, 'This reset link is invalid or has expired', 'RESET_LINK_INVALID');
  }

  assertActive(user);

  const passwordHash = await bcrypt.hash(input.newPassword, BCRYPT_ROUNDS);
  const updated = await prisma.user.update({
    where: { id: user.id },
    data: {
      passwordHash,
      tokenVersion: { increment: 1 },
      mustChangePassword: false,
      failedSignIns: 0,
      authProvider:
        user.authProvider === AuthProvider.GOOGLE ? AuthProvider.BOTH : user.authProvider,
    },
  });

  return authResponse(updated);
}
