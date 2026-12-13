import { Prisma } from '@prisma/client';
import { AppError } from '../../lib/http';
import { prisma } from '../../lib/prisma';
import { learnerWhere } from '../metrics/learners';
import { FLAG_TYPES, NEW_INACTIVE_LIMIT_DAYS, findStudentsToWatch, type FlagType, type WatchThresholds } from './watch.detect';

/*
 * Students to watch. A flag goes up once when a learner meets a rule and stays
 * on the list until an admin marks it handled or the reason goes away (they
 * practise again, sign in, renew). A handled flag that is still true is not
 * raised again; once its reason has gone, the same thing happening later
 * raises a new one.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const REFRESH_EVERY_MS = 5 * 60 * 1000;
const SWEEP_EVERY_MS = 60 * 60 * 1000;
const HANDLED_SHOWN_DAYS = 30;
const HANDLED_SHOWN = 100;

const DEFAULTS: WatchThresholds = {
  inactiveDays: 5,
  failedSignIns: 3,
  missedClasses: 2,
  scoreDropPoints: 10,
  stuckWeeks: 3,
  proEndingDays: 5,
  freeLimitDays: 3,
};

export async function getWatchSettings(): Promise<WatchThresholds> {
  const row = await prisma.watchSettings.findUnique({ where: { id: 'default' } });
  if (!row) return DEFAULTS;
  const { id: _id, updatedAt: _updatedAt, ...limits } = row;
  return limits;
}

export async function saveWatchSettings(limits: WatchThresholds) {
  await prisma.watchSettings.upsert({ where: { id: 'default' }, create: { id: 'default', ...limits }, update: limits });
  await refreshWatchFlags();
  return limits;
}

/** Raises new flags and clears the ones whose reason has gone. */
export async function refreshWatchFlags(now = new Date()) {
  const limits = await getWatchSettings();
  // Read the live flags first: one raised by another server meanwhile is then
  // left alone, not cleared by what we saw before it.
  const live = await prisma.watchFlag.findMany({
    where: { clearedAt: null },
    select: { id: true, userId: true, type: true, detail: true, handledAt: true },
  });
  const { found, paid } = await findStudentsToWatch(limits, now);

  const keyOf = (row: { userId: string; type: string }) => `${row.userId} ${row.type}`;
  const foundByKey = new Map(found.map((row) => [keyOf(row), row]));
  const liveKeys = new Set(live.map(keyOf));

  // Pro running out and the free limit are about a few days. If nobody got to
  // them in time they stay listed until handled, or until the learner pays.
  const stillWaiting = (flag: (typeof live)[number]) => {
    if (flag.handledAt) return false;
    const end = paid.get(flag.userId);
    if (flag.type === 'PRO_ENDING') return !end || end.getTime() <= now.getTime() + limits.proEndingDays * DAY_MS;
    if (flag.type === 'FREE_LIMIT') return !end || end <= now;
    return false;
  };

  const cleared = live.filter((flag) => !foundByKey.has(keyOf(flag)) && !stillWaiting(flag)).map((flag) => flag.id);
  if (cleared.length > 0) {
    await prisma.watchFlag.updateMany({ where: { id: { in: cleared }, clearedAt: null }, data: { clearedAt: now } });
  }
  for (const flag of live) {
    const detail = foundByKey.get(keyOf(flag))?.detail;
    if (detail && detail !== flag.detail && !flag.handledAt) {
      await prisma.watchFlag.updateMany({ where: { id: flag.id }, data: { detail } });
    }
  }
  const raised = await raiseFlags(
    found
      .filter((row) => row.fresh && !liveKeys.has(keyOf(row)))
      .map((row) => ({ userId: row.userId, type: row.type, detail: row.detail, raisedAt: now })),
  );
  return { raised, cleared: cleared.length };
}

/** The index on live flags drops a second copy if two servers raise the same one at once. */
async function raiseFlags(rows: Prisma.WatchFlagCreateManyInput[]): Promise<number> {
  try {
    return (await prisma.watchFlag.createMany({ data: rows, skipDuplicates: true })).count;
  } catch (error) {
    const accountGone = error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2003';
    if (!accountGone) throw error;
    // An account was deleted since we looked. Leave it out and keep the rest.
    if (rows.length === 1) return 0;
    let count = 0;
    for (const row of rows) count += await raiseFlags([row]);
    return count;
  }
}

let refreshedAt = 0;
let refreshing: Promise<unknown> | null = null;

/** Refreshes when the last look is over 5 minutes old; requests at the same time share one. */
export async function refreshIfStale() {
  if (Date.now() - refreshedAt < REFRESH_EVERY_MS) return;
  refreshing ??= refreshWatchFlags()
    .then(() => {
      refreshedAt = Date.now();
    })
    .finally(() => {
      refreshing = null;
    });
  await refreshing;
}

const learnerSelect = {
  id: true,
  name: true,
  email: true,
  learnerProfile: { select: { department: true, whatsapp: true } },
} as const;

export async function listWatchFlags() {
  await refreshIfStale();
  const listed = { ...learnerWhere, status: 'ACTIVE' as const };
  const [open, handled, settings] = await Promise.all([
    prisma.watchFlag.findMany({
      where: { clearedAt: null, handledAt: null, user: listed },
      select: { id: true, type: true, detail: true, raisedAt: true, user: { select: learnerSelect } },
      orderBy: { raisedAt: 'desc' },
    }),
    prisma.watchFlag.findMany({
      where: { handledAt: { gte: new Date(Date.now() - HANDLED_SHOWN_DAYS * DAY_MS) }, user: listed },
      select: {
        id: true,
        type: true,
        detail: true,
        handledAt: true,
        note: true,
        clearedAt: true,
        user: { select: { id: true, name: true } },
        handledBy: { select: { name: true } },
      },
      orderBy: { handledAt: 'desc' },
      take: HANDLED_SHOWN,
    }),
    getWatchSettings(),
  ]);

  const rank = (type: string) => FLAG_TYPES.indexOf(type as FlagType);
  const students = new Map<string, ReturnType<typeof studentRow>>();
  for (const flag of [...open].sort((a, b) => rank(a.type) - rank(b.type))) {
    const row = students.get(flag.user.id) ?? studentRow(flag.user);
    row.flags.push({ id: flag.id, type: flag.type, detail: flag.detail, raisedAt: flag.raisedAt.toISOString() });
    students.set(flag.user.id, row);
  }
  const counts = Object.fromEntries(FLAG_TYPES.map((type) => [type, open.filter((flag) => flag.type === type).length]));
  return {
    // Most urgent flag first, newest first within a kind.
    students: [...students.values()],
    counts,
    settings,
    newInactiveLimitDays: NEW_INACTIVE_LIMIT_DAYS,
    handled: handled.map((flag) => ({
      id: flag.id,
      type: flag.type,
      detail: flag.detail,
      student: flag.user,
      handledAt: flag.handledAt!.toISOString(),
      handledBy: flag.handledBy?.name ?? null,
      note: flag.note,
      resolvedAt: flag.clearedAt?.toISOString() ?? null,
    })),
  };
}

function studentRow(user: {
  id: string;
  name: string;
  email: string;
  learnerProfile: { department: string | null; whatsapp: string | null } | null;
}) {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    department: user.learnerProfile?.department ?? null,
    whatsapp: user.learnerProfile?.whatsapp ?? null,
    flags: [] as Array<{ id: string; type: string; detail: string; raisedAt: string }>,
  };
}

export async function handleWatchFlag(adminId: string, flagId: string, note?: string) {
  const { count } = await prisma.watchFlag.updateMany({
    where: { id: flagId, handledAt: null },
    data: { handledAt: new Date(), handledById: adminId, note: note || null },
  });
  const flag = await flagWithNames(flagId);
  if (count === 0) {
    throw new AppError(409, `${flag.handledBy?.name ?? 'Another admin'} has already handled this.`);
  }
  return flag;
}

/** Puts a flag marked by mistake back on the list. */
export async function reopenWatchFlag(flagId: string) {
  const { count } = await prisma.watchFlag.updateMany({
    where: { id: flagId, handledAt: { not: null }, clearedAt: null },
    data: { handledAt: null, handledById: null, note: null },
  });
  const flag = await flagWithNames(flagId);
  if (count === 0) throw new AppError(409, 'This one has since been resolved, so it cannot go back on the list.');
  return flag;
}

async function flagWithNames(flagId: string) {
  const flag = await prisma.watchFlag.findUnique({
    where: { id: flagId },
    select: { id: true, type: true, detail: true, user: { select: { id: true, name: true } }, handledBy: { select: { name: true } } },
  });
  if (!flag) throw new AppError(404, 'That flag no longer exists.');
  return flag;
}

/** Looks every hour, so a flag's date is right even when nobody opens the page. */
export function startWatchFlags() {
  const run = () => {
    refreshIfStale().catch((error) => console.error('Students to watch failed:', (error as Error).message));
  };
  run();
  const timer = setInterval(run, SWEEP_EVERY_MS);
  timer.unref();
  return timer;
}
