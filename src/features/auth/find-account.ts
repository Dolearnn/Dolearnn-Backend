import { prisma } from '../../lib/prisma';

/**
 * The account an email or a Google sign-in leads to. A duplicate that was
 * merged (admin/accounts/merge-accounts.ts) leads to the account that was kept.
 */
export async function findAccount(where: { email: string } | { googleId: string }) {
  const user = await prisma.user.findUnique({ where, include: { mergedInto: true } });
  if (!user) return null;
  const { mergedInto, ...account } = user;
  return mergedInto ?? account;
}
