import { randomInt } from 'node:crypto';
import { AccountStatus, Prisma } from '@prisma/client';
import { AppError } from '../../lib/http';
import { prisma } from '../../lib/prisma';

/*
 * Each learner has one code. Links they share carry it, so a sign-up can be
 * traced to the learner who brought it.
 */

// No 0/O/1/I/L, so a code copied by hand off a picture is hard to get wrong.
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 7;
const TRIES = 5;

export const makeCode = (length = CODE_LENGTH) => Array.from({ length }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');

/** The learner's code, made the first time it is asked for. */
export async function inviteCodeFor(userId: string) {
  const saved = () => prisma.user.findUnique({ where: { id: userId }, select: { inviteCode: true } });
  const existing = (await saved())?.inviteCode;
  if (existing) return existing;

  for (let attempt = 0; attempt < TRIES; attempt += 1) {
    const code = makeCode();
    try {
      // Only fills an empty code, so two requests at once end with the same one.
      const { count } = await prisma.user.updateMany({ where: { id: userId, inviteCode: null }, data: { inviteCode: code } });
      if (count === 1) return code;
      const theirs = (await saved())?.inviteCode;
      if (theirs) return theirs;
      break;
    } catch (error) {
      const taken = error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
      if (!taken) throw error;
    }
  }
  throw new AppError(503, 'We could not make your link. Please try again.');
}

/** Whose link brought a new account. An unknown code is ignored: it must never stop a sign-up. */
export async function inviterId(code: string | undefined) {
  if (!code) return null;
  const inviter = await prisma.user.findFirst({
    // A link shared from an account that was since merged counts for the one that was kept.
    where: { inviteCode: code, OR: [{ status: AccountStatus.ACTIVE }, { mergedInto: { status: AccountStatus.ACTIVE } }] },
    select: { id: true, mergedIntoId: true },
  });
  return inviter ? (inviter.mergedIntoId ?? inviter.id) : null;
}
