import { Prisma, type Role } from '@prisma/client';
import { AppError } from '../../lib/http';
import { prisma } from '../../lib/prisma';
import { naira } from '../../lib/pricing';
import { AuditCategory, recordActivity } from '../audit/audit.service';
import { getPlanRow, priceOf } from '../billing/plans';
import { makeCode } from '../invites/invites.service';
import { forgetEvents } from './mock-events.service';
import { OFFER_PRODUCT } from './offer';
import { pickPapers } from './papers';

/** Live events with their mini-mock link, and what each one brought in. */

type Admin = { id: string; role: Role; email: string };
export type EventInput = { name: string; startsAt: Date; endsAt: Date; offerPrice: number | null; offerEndsAt: Date | null };

const CODE_LENGTH = 5;
// No utm_source on the link: opened from a direct message, a poster or the browser's history.
const NO_SOURCE = 'direct';

async function check(input: EventInput) {
  if (input.endsAt <= input.startsAt) throw new AppError(400, 'The link must close after it opens.');
  if ((input.offerPrice === null) !== (input.offerEndsAt === null)) {
    throw new AppError(400, 'An offer needs both a price and the time it ends.');
  }
  if (input.offerPrice === null || input.offerEndsAt === null) return;
  if (input.offerEndsAt <= input.startsAt) throw new AppError(400, 'The offer must end after the link opens.');
  const usual = priceOf(await getPlanRow(OFFER_PRODUCT));
  if (input.offerPrice >= usual) throw new AppError(400, `The offer must be less than the usual ${naira(usual)}.`);
}

const log = (admin: Admin, action: string, id: string, summary: string) =>
  recordActivity({ actor: admin, action, entityType: 'MOCK_EVENT', entityId: id, category: AuditCategory.ADMIN, summary });

const pick = ({ name, startsAt, endsAt, offerPrice, offerEndsAt }: EventInput) => ({ name, startsAt, endsAt, offerPrice, offerEndsAt });

export async function createEvent(admin: Admin, input: EventInput) {
  await check(input);
  if (input.endsAt <= new Date()) throw new AppError(400, 'Choose times in the future.');
  const papers = await pickPapers();
  const event = await prisma.mockEvent.create({ data: { ...pick(input), papers, code: makeCode(CODE_LENGTH), createdById: admin.id } });
  // Someone may have tried the code before it existed.
  forgetEvents();
  log(admin, 'MOCK_EVENT_CREATED', event.id, `Made the mini-mock “${event.name}” (${event.code})`);
  return listEvents();
}

export async function updateEvent(admin: Admin, id: string, input: EventInput) {
  await check(input);
  const event = await prisma.mockEvent.update({ where: { id }, data: pick(input) }).catch((error) => {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') throw new AppError(404, 'This event was not found.');
    throw error;
  });
  forgetEvents();
  log(admin, 'MOCK_EVENT_CHANGED', id, `Changed the mini-mock “${event.name}” (${event.code})`);
  return listEvents();
}

type SourceRow = { eventId: string; source: string; started: number; finished: number; average: number | null; joined: number; paid: number };

/**
 * Started, finished, joined and paid for each event, by where they came from.
 * Joined: made an account after starting as a visitor. Paid: first paid for Pro
 * after starting. Test accounts are left out.
 */
async function funnel() {
  return prisma.$queryRaw<SourceRow[]>(Prisma.sql`
    SELECT e."eventId", COALESCE(e."source", ${NO_SOURCE}) AS "source",
           COUNT(*)::int AS "started",
           COUNT(e."submittedAt")::int AS "finished",
           AVG(e."correctCount" * 100.0 / NULLIF(e."totalQuestions", 0)) FILTER (WHERE e."submittedAt" IS NOT NULL)::float8 AS "average",
           COUNT(*) FILTER (WHERE e."claimedAt" IS NOT NULL AND u."createdAt" >= e."startedAt")::int AS "joined",
           COUNT(*) FILTER (WHERE pay."first" >= e."startedAt")::int AS "paid"
    FROM "MockEntry" e
    LEFT JOIN "User" u ON u."id" = e."userId"
    LEFT JOIN LATERAL (
      SELECT MIN(p."paidAt") AS "first" FROM "PlanPurchase" p
      WHERE p."userId" = e."userId" AND p."status" = 'PAID' AND p."refundedAt" IS NULL AND p."amount" > 0
    ) pay ON TRUE
    WHERE u."id" IS NULL OR NOT u."isTest"
    GROUP BY 1, 2
    ORDER BY 3 DESC`);
}

export async function listEvents() {
  const [events, rows, offers, plan] = await Promise.all([
    prisma.mockEvent.findMany({ orderBy: { startsAt: 'desc' }, take: 100 }),
    funnel(),
    prisma.planPurchase.groupBy({
      by: ['offerEventId'],
      where: { offerEventId: { not: null }, status: 'PAID', refundedAt: null, user: { isTest: false } },
      _count: { _all: true },
      _sum: { amount: true },
    }),
    getPlanRow(OFFER_PRODUCT),
  ]);
  return {
    usualPrice: priceOf(plan),
    events: events.map((event) => {
      const sources = rows.filter((row) => row.eventId === event.id);
      const total = (key: 'started' | 'finished' | 'joined' | 'paid') => sources.reduce((sum, row) => sum + row[key], 0);
      const finished = total('finished');
      const offer = offers.find((row) => row.offerEventId === event.id);
      return {
        id: event.id,
        code: event.code,
        name: event.name,
        startsAt: event.startsAt,
        endsAt: event.endsAt,
        offerPrice: event.offerPrice,
        offerEndsAt: event.offerEndsAt,
        started: total('started'),
        finished,
        joined: total('joined'),
        paid: total('paid'),
        averagePercent: finished > 0 ? Math.round(sources.reduce((sum, row) => sum + (row.average ?? 0) * row.finished, 0) / finished) : null,
        offerSales: { count: offer?._count._all ?? 0, amount: offer?._sum.amount ?? 0 },
        sources: sources.map(({ source, started, finished: done, joined, paid }) => ({ source, started, finished: done, joined, paid })),
      };
    }),
  };
}
