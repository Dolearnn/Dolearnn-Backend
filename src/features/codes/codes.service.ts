import { Prisma, Role } from '@prisma/client';
import { AppError } from '../../lib/http';
import { prisma } from '../../lib/prisma';
import { naira } from '../../lib/pricing';
import { AuditCategory, recordActivity } from '../audit/audit.service';
import { getRules } from '../billing/plans';
import { addBonus, lockPlan } from '../billing/pro-bonus';
import { makeCode } from '../invites/invites.service';
import { createNotification } from '../notifications/notification.service';

/*
 * Pro codes sold together to a school or a lesson centre. The school pays once
 * and hands out the codes; each gives one learner Pro for the batch's days. The
 * money belongs to the batch, so it is never mixed with learners' own payments.
 */
const CODE_LENGTH = 8;
export const MAX_CODES = 500;

type Admin = { id: string; role: Role; email: string };

/** "abcd-efgh" and "ABCD EFGH" are the same code. */
export const normaliseCode = (code: string) => code.toUpperCase().replace(/[^A-Z0-9]/g, '');

const lagosDate = (date: Date) =>
  date.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Africa/Lagos' });

const isTaken = (error: unknown) => error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';

export type BatchInput = {
  buyer: string;
  count: number;
  days: number;
  amount: number;
  bankReference?: string;
  note?: string;
  expiresAt: Date;
};

export async function createBatch(admin: Admin, input: BatchInput) {
  if (input.expiresAt <= new Date()) throw new AppError(400, 'Choose a last day in the future.');
  // Stored the way billing stores it, so one transfer cannot be recorded in both places.
  const bankReference = input.bankReference?.replace(/\s+/g, '').toUpperCase() || null;
  if (input.amount > 0 && !bankReference) throw new AppError(400, 'Enter the bank reference for this payment.');
  if (bankReference) {
    const [batch, payment] = await Promise.all([
      prisma.proCodeBatch.findUnique({ where: { bankReference }, select: { buyer: true } }),
      prisma.planPurchase.findUnique({ where: { bankReference }, select: { user: { select: { name: true } } } }),
    ]);
    const usedFor = batch?.buyer ?? payment?.user.name;
    if (usedFor) {
      throw new AppError(409, `Bank reference ${bankReference} was already recorded for ${usedFor}. Nothing was added.`, 'DUPLICATE_REFERENCE');
    }
  }

  const codes = new Set<string>();
  while (codes.size < input.count) codes.add(makeCode(CODE_LENGTH));
  const batch = await prisma.proCodeBatch
    .create({
      data: {
        buyer: input.buyer,
        days: input.days,
        amount: input.amount,
        bankReference,
        note: input.note || null,
        expiresAt: input.expiresAt,
        createdById: admin.id,
        codes: { createMany: { data: [...codes].map((code) => ({ code })) } },
      },
    })
    .catch((error) => {
      // The same sale saved twice at once, or (about one in a billion) a code that exists already.
      if (isTaken(error)) throw new AppError(409, 'These codes were not saved. Check that this sale is not already in the list, then try again.');
      throw error;
    });

  recordActivity({
    actor: admin,
    action: 'PRO_CODES_CREATED',
    entityType: 'PRO_CODE_BATCH',
    entityId: batch.id,
    category: AuditCategory.PAYMENTS,
    summary: `Made ${input.count} Pro codes of ${input.days} days for ${input.buyer} (${naira(input.amount)})`,
    metadata: { count: input.count, days: input.days, amount: input.amount, bankReference },
  });
  return getBatch(batch.id);
}

export async function listBatches() {
  const [batches, used, cancelled] = await Promise.all([
    prisma.proCodeBatch.findMany({ orderBy: { createdAt: 'desc' }, take: 200, include: { _count: { select: { codes: true } } } }),
    prisma.proCode.groupBy({ by: ['batchId'], where: { usedAt: { not: null } }, _count: { _all: true } }),
    prisma.proCode.groupBy({ by: ['batchId'], where: { cancelledAt: { not: null } }, _count: { _all: true } }),
  ]);
  const countOf = (rows: typeof used, id: string) => rows.find((row) => row.batchId === id)?._count._all ?? 0;
  return {
    batches: batches.map(({ _count, ...batch }) => ({
      ...batch,
      codes: _count.codes,
      used: countOf(used, batch.id),
      cancelled: countOf(cancelled, batch.id),
    })),
  };
}

export async function getBatch(id: string) {
  const batch = await prisma.proCodeBatch.findUnique({
    where: { id },
    include: {
      codes: {
        orderBy: [{ usedAt: { sort: 'desc', nulls: 'last' } }, { code: 'asc' }],
        select: { id: true, code: true, usedAt: true, cancelledAt: true, user: { select: { id: true, name: true } } },
      },
    },
  });
  if (!batch) throw new AppError(404, 'These codes were not found.');
  return batch;
}

/** Unused codes stop working. Learners who used one keep their Pro. */
export async function cancelUnused(admin: Admin, id: string) {
  const batch = await getBatch(id);
  const { count } = await prisma.proCode.updateMany({ where: { batchId: id, usedAt: null, cancelledAt: null }, data: { cancelledAt: new Date() } });
  if (count === 0) return batch;
  recordActivity({
    actor: admin,
    action: 'PRO_CODES_CANCELLED',
    entityType: 'PRO_CODE_BATCH',
    entityId: id,
    category: AuditCategory.PAYMENTS,
    summary: `Cancelled ${count} unused Pro codes of ${batch.buyer}`,
  });
  return getBatch(id);
}

/** A learner uses a code: Pro is on, after any they already have. */
export async function redeemCode(user: { id: string; email: string; role: Role }, input: string) {
  if (user.role !== Role.STUDENT && user.role !== Role.PARENT) throw new AppError(403, 'Pro codes are for learner accounts.');
  const found = await prisma.proCode.findUnique({ where: { code: normaliseCode(input) }, include: { batch: true } });
  if (!found) throw new AppError(404, 'We do not know this code. Check each letter and try again.', 'CODE_UNKNOWN');
  const { batch } = found;
  const taken = () => new AppError(409, 'Someone has already used this code. Ask your school for another one.', 'CODE_USED');
  if (found.userId === user.id) throw new AppError(409, 'You have already used this code. The Pro time is on your account.', 'CODE_YOURS');
  if (found.usedAt) throw taken();
  if (found.cancelledAt) throw new AppError(409, 'This code was cancelled. Ask your school for another one.', 'CODE_CANCELLED');
  if (batch.expiresAt <= new Date()) throw new AppError(409, `The last day to use this code was ${lagosDate(batch.expiresAt)}.`, 'CODE_EXPIRED');

  const { cycleStartsAt } = await getRules();
  const bonus = await prisma
    .$transaction(async (db) => {
      await lockPlan(db, user.id);
      // Only one person can take an unused code, however many try at once.
      const { count } = await db.proCode.updateMany({
        where: { id: found.id, usedAt: null, cancelledAt: null },
        data: { userId: user.id, usedAt: new Date() },
      });
      if (count === 0) throw taken();
      return addBonus(db, { userId: user.id, days: batch.days, source: 'CODE', countFrom: cycleStartsAt });
    })
    .catch((error) => {
      if (isTaken(error)) throw new AppError(409, `You have already used a code from ${batch.buyer}. Each student gets one.`, 'CODE_ONE_EACH');
      throw error;
    });

  recordActivity({
    actor: user,
    action: 'PRO_CODE_USED',
    entityType: 'PRO_CODE_BATCH',
    entityId: batch.id,
    category: AuditCategory.PAYMENTS,
    summary: `Used a Pro code from ${batch.buyer}: ${batch.days} days`,
    metadata: { days: batch.days, endsAt: bonus.endsAt.toISOString() },
  });
  await createNotification({
    userId: user.id,
    role: user.role,
    title: 'Pro is on',
    body: `Your code from ${batch.buyer} gives you Pro until ${lagosDate(bonus.endsAt)}: unlimited quizzes, full UTME papers and live classes.`,
    link: '/student/classes',
  }).catch((error) => console.error('Could not announce the code:', (error as Error).message));
  return { buyer: batch.buyer, days: batch.days, endsAt: bonus.endsAt };
}
