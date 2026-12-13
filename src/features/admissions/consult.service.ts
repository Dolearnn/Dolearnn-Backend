import crypto from 'crypto';
import {
  AdmBookingStatus,
  AdmConsultantStatus,
  AdmPaymentStatus,
  AdmSlotStatus,
  PaymentGateway,
  Prisma,
  Role,
} from '@prisma/client';
import { z } from 'zod';
import { AppError } from '../../lib/http';
import { naira } from '../../lib/pricing';
import { prisma } from '../../lib/prisma';
import {
  initializeTransaction,
  paystackEnabled,
  refundTransaction,
  verifyTransaction,
  type PaystackTransaction,
} from '../billing/paystack';
import { raiseAdminAlert } from '../alerts/alerts.service';
import { createNotification } from '../notifications/notification.service';
import { requireConsultant } from './access';
import { getSettings, splitPrice } from './settings';
import { admissionsUrl, httpsUrl, lagosDateTime, optionalText, optionalUrl, paginate, toNumber } from './shared';

/*
 * The consultation marketplace: approved consultants publish time slots,
 * learners book one (paying through Paystack unless it is free), and both
 * sides can cancel or reschedule within the platform's rules.
 *
 * A slot is claimed with one conditional update ("only if it is still OPEN"),
 * so two learners can never hold the same slot, and AdmSlot.bookingId is
 * unique as a second guard.
 */

const REFERENCE_PREFIX = 'ADM';
const STUDENT_LINK = '/admissions/dashboard/consultations';
const CONSULTANT_LINK = '/admissions/consultant';
const MAX_PENDING_PER_LEARNER = 3;
const HOUR = 60 * 60 * 1000;

type Actor = { id: string; role: Role; email: string; name?: string };

export function isAdmissionsReference(reference: string) {
  return reference.toUpperCase().startsWith(`${REFERENCE_PREFIX}-`);
}

function newReference() {
  return `${REFERENCE_PREFIX}-${Date.now().toString(36)}-${crypto.randomBytes(6).toString('hex')}`.toUpperCase();
}

function fallbackMeetingUrl() {
  return `https://meet.jit.si/DoLearnn-${crypto.randomBytes(9).toString('hex')}`;
}

function notifyQuietly(promise: Promise<unknown>) {
  promise.catch((error) => console.error('[admissions] notification failed', error instanceof Error ? error.message : error));
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

export const consultantProfileSchema = z.object({
  displayName: z.string().trim().min(2).max(80),
  photoUrl: optionalUrl,
  bio: z.string().trim().min(40, 'Tell learners a little more about yourself (at least 40 characters).').max(2000),
  qualifications: z.array(z.string().trim().min(2).max(160)).max(10).default([]),
  yearsExperience: z.number().int().min(0).max(60).nullable().optional(),
  price: z.number().int().min(0).max(1_000_000),
  sessionMinutes: z.number().int().refine((value) => [20, 30, 45, 60, 90].includes(value), 'Sessions are 20, 30, 45, 60 or 90 minutes.'),
  meetingUrl: optionalUrl,
  categoryIds: z.array(z.string().min(1).max(40)).min(1, 'Choose at least one area you can help with.').max(9),
});

export const slotsSchema = z.union([
  z.object({ startsAt: z.array(z.coerce.date()).min(1).max(100) }),
  z.object({
    // A weekly pattern: these weekdays (0 = Sunday) at these Lagos times, for N weeks.
    weekly: z.object({
      weekdays: z.array(z.number().int().min(0).max(6)).min(1).max(7),
      times: z.array(z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use 24-hour times like 09:30')).min(1).max(12),
      weeks: z.number().int().min(1).max(8),
      from: z.coerce.date().optional(),
    }),
  }),
]);

export const bookingSchema = z.object({
  slotId: z.string().min(1).max(40),
  categoryId: z.string().min(1).max(40),
  concern: z.string().trim().min(10, 'Tell the consultant briefly what you need help with.').max(1500),
});

export const reviewSchema = z.object({
  rating: z.number().int().min(1).max(5),
  comment: optionalText(1000),
});

export const meetingSchema = z.object({ meetingUrl: httpsUrl });

// ---------------------------------------------------------------------------
// Public directory
// ---------------------------------------------------------------------------

export function listCategories() {
  return prisma.admConsultCategory.findMany({
    where: { active: true },
    orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    select: { id: true, slug: true, name: true, description: true },
  });
}

async function earliestBookable() {
  const settings = await getSettings();
  return new Date(Date.now() + settings.minNoticeHours * HOUR);
}

function serializeConsultantCard(
  consultant: Prisma.AdmConsultantGetPayload<{ include: { categories: { include: { category: true } } } }>,
  nextSlot: Date | null,
) {
  return {
    id: consultant.id,
    displayName: consultant.displayName,
    photoUrl: consultant.photoUrl,
    bio: consultant.bio,
    qualifications: consultant.qualifications,
    yearsExperience: consultant.yearsExperience,
    experienceVerified: consultant.experienceVerified,
    price: consultant.price,
    sessionMinutes: consultant.sessionMinutes,
    ratingAvg: consultant.ratingCount > 0 ? toNumber(consultant.ratingAvg) : null,
    ratingCount: consultant.ratingCount,
    categories: consultant.categories.map((entry) => ({ id: entry.category.id, slug: entry.category.slug, name: entry.category.name })),
    nextAvailable: nextSlot,
  };
}

export async function listConsultants(query: { category?: string; q?: string; maxPrice?: number; page: number; pageSize: number }) {
  const where: Prisma.AdmConsultantWhereInput = {
    status: AdmConsultantStatus.APPROVED,
    ...(query.category ? { categories: { some: { category: { slug: query.category } } } } : {}),
    ...(query.maxPrice !== undefined ? { price: { lte: query.maxPrice } } : {}),
    ...(query.q
      ? {
          OR: [
            { displayName: { contains: query.q, mode: 'insensitive' } },
            { bio: { contains: query.q, mode: 'insensitive' } },
          ],
        }
      : {}),
  };
  const [total, consultants, from] = await Promise.all([
    prisma.admConsultant.count({ where }),
    prisma.admConsultant.findMany({
      where,
      orderBy: [{ ratingCount: 'desc' }, { approvedAt: 'asc' }],
      include: { categories: { include: { category: true } } },
      ...paginate(query.page, query.pageSize),
    }),
    earliestBookable(),
  ]);
  const next = consultants.length
    ? await prisma.admSlot.groupBy({
        by: ['consultantId'],
        where: { consultantId: { in: consultants.map((entry) => entry.id) }, status: AdmSlotStatus.OPEN, startsAt: { gte: from } },
        _min: { startsAt: true },
      })
    : [];
  const nextBy = new Map(next.map((entry) => [entry.consultantId, entry._min.startsAt]));
  return {
    total,
    page: query.page,
    pageSize: query.pageSize,
    items: consultants.map((consultant) => serializeConsultantCard(consultant, nextBy.get(consultant.id) ?? null)),
  };
}

export async function getConsultant(id: string) {
  const consultant = await prisma.admConsultant.findFirst({
    where: { id, status: AdmConsultantStatus.APPROVED },
    include: { categories: { include: { category: true } } },
  });
  if (!consultant) throw new AppError(404, 'Consultant not found');
  const from = await earliestBookable();
  const [slots, reviews] = await Promise.all([
    prisma.admSlot.findMany({
      where: { consultantId: id, status: AdmSlotStatus.OPEN, startsAt: { gte: from, lte: new Date(Date.now() + 60 * 24 * HOUR) } },
      orderBy: { startsAt: 'asc' },
      take: 200,
      select: { id: true, startsAt: true, endsAt: true },
    }),
    prisma.admReview.findMany({
      where: { consultantId: id, hidden: false },
      orderBy: { createdAt: 'desc' },
      take: 20,
      select: { id: true, rating: true, comment: true, createdAt: true, user: { select: { name: true } } },
    }),
  ]);
  return {
    consultant: serializeConsultantCard(consultant, slots[0]?.startsAt ?? null),
    slots,
    reviews: reviews.map((review) => ({
      id: review.id,
      rating: review.rating,
      comment: review.comment,
      createdAt: review.createdAt,
      // First name only: reviews are public.
      author: review.user.name.split(/\s+/)[0] ?? 'Learner',
    })),
  };
}

// ---------------------------------------------------------------------------
// Consultant workspace
// ---------------------------------------------------------------------------

async function checkProfile(input: z.infer<typeof consultantProfileSchema>) {
  const settings = await getSettings();
  if (input.price !== 0 && (input.price < settings.minConsultationPrice || input.price > settings.maxConsultationPrice)) {
    throw new AppError(400, `Set a price between ${naira(settings.minConsultationPrice)} and ${naira(settings.maxConsultationPrice)}, or 0 for free sessions.`);
  }
  const categories = await prisma.admConsultCategory.count({ where: { id: { in: input.categoryIds }, active: true } });
  if (categories !== new Set(input.categoryIds).size) throw new AppError(400, 'One of the chosen areas was not found.');
}

export async function applyAsConsultant(user: Actor, input: z.infer<typeof consultantProfileSchema>) {
  await checkProfile(input);
  const existing = await prisma.admConsultant.findUnique({ where: { userId: user.id } });
  if (existing?.status === AdmConsultantStatus.SUSPENDED) {
    throw new AppError(403, 'Your consultant profile is suspended. Contact the admissions team.');
  }
  const data = {
    displayName: input.displayName,
    photoUrl: input.photoUrl ?? null,
    bio: input.bio,
    qualifications: input.qualifications,
    yearsExperience: input.yearsExperience ?? null,
    price: input.price,
    sessionMinutes: input.sessionMinutes,
    meetingUrl: input.meetingUrl ?? null,
  };
  const categoryIds = Array.from(new Set(input.categoryIds));
  // Experience and qualifications are re-checked whenever they change.
  const claimsChanged =
    existing &&
    (existing.yearsExperience !== data.yearsExperience || existing.qualifications.join('|') !== data.qualifications.join('|'));
  const consultant = await prisma.$transaction(async (db) => {
    const saved = existing
      ? await db.admConsultant.update({
          where: { id: existing.id },
          data: {
            ...data,
            ...(claimsChanged ? { experienceVerified: false } : {}),
            ...(existing.status === AdmConsultantStatus.REJECTED ? { status: AdmConsultantStatus.PENDING, statusNote: null } : {}),
          },
        })
      : await db.admConsultant.create({ data: { userId: user.id, ...data } });
    await db.admConsultantCategory.deleteMany({ where: { consultantId: saved.id } });
    await db.admConsultantCategory.createMany({ data: categoryIds.map((categoryId) => ({ consultantId: saved.id, categoryId })) });
    return saved;
  });
  if (!existing || existing.status === AdmConsultantStatus.REJECTED) {
    notifyQuietly(
      raiseAdminAlert({
        kind: 'CONSULTANT_APPLIED',
        key: `consultant:${consultant.id}:${Date.now()}`,
        title: input.displayName,
        body: `${input.displayName} applied to give admission consultations (${input.price ? naira(input.price) : 'free'} per ${input.sessionMinutes}-minute session). Review it in Admissions → Consultants.`,
        link: '/admissions/manage/consultants',
      }),
    );
  }
  return getMyConsultant(user.id, consultant.id);
}

export async function getMyConsultant(userId: string, knownId?: string) {
  const consultant = await prisma.admConsultant.findUnique({
    where: knownId ? { id: knownId } : { userId },
    include: { categories: { include: { category: true } } },
  });
  if (!consultant) return { consultant: null };
  const now = new Date();
  const [upcoming, completed, earnings, openSlots] = await Promise.all([
    prisma.admBooking.count({ where: { consultantId: consultant.id, status: AdmBookingStatus.CONFIRMED, endsAt: { gt: now } } }),
    prisma.admBooking.count({ where: { consultantId: consultant.id, status: AdmBookingStatus.COMPLETED } }),
    prisma.admBooking.aggregate({
      where: { consultantId: consultant.id, status: AdmBookingStatus.COMPLETED, paymentStatus: AdmPaymentStatus.PAID },
      _sum: { consultantEarning: true },
    }),
    prisma.admSlot.count({ where: { consultantId: consultant.id, status: AdmSlotStatus.OPEN, startsAt: { gt: now } } }),
  ]);
  return {
    consultant: {
      ...serializeConsultantCard(consultant, null),
      status: consultant.status,
      statusNote: consultant.statusNote,
      meetingUrl: consultant.meetingUrl,
      approvedAt: consultant.approvedAt,
    },
    stats: { upcoming, completed, earnings: earnings._sum.consultantEarning ?? 0, openSlots },
  };
}

export async function listMySlots(userId: string, range: { from?: Date; to?: Date }) {
  const consultant = await requireConsultant(userId);
  const from = range.from ?? new Date(Date.now() - 24 * HOUR);
  const to = range.to ?? new Date(from.getTime() + 60 * 24 * HOUR);
  return prisma.admSlot.findMany({
    where: { consultantId: consultant.id, startsAt: { gte: from, lte: to } },
    orderBy: { startsAt: 'asc' },
    take: 500,
    select: { id: true, startsAt: true, endsAt: true, status: true, bookingId: true },
  });
}

/** Expands a weekly pattern into start times (Lagos is UTC+1 all year). */
export function expandWeekly(pattern: { weekdays: number[]; times: string[]; weeks: number; from?: Date }, now = new Date()) {
  const start = pattern.from && pattern.from > now ? pattern.from : now;
  const lagosToday = new Date(start.getTime() + HOUR).toISOString().slice(0, 10);
  const starts: Date[] = [];
  for (let day = 0; day < pattern.weeks * 7; day += 1) {
    const date = new Date(`${lagosToday}T00:00:00+01:00`);
    date.setUTCDate(date.getUTCDate() + day);
    const ymd = new Date(date.getTime() + HOUR).toISOString().slice(0, 10);
    const weekday = new Date(`${ymd}T12:00:00+01:00`).getUTCDay();
    if (!pattern.weekdays.includes(weekday)) continue;
    for (const time of pattern.times) {
      const at = new Date(`${ymd}T${time}:00+01:00`);
      if (at > start) starts.push(at);
    }
  }
  return starts.sort((a, b) => a.getTime() - b.getTime());
}

export async function addSlots(userId: string, input: z.infer<typeof slotsSchema>) {
  const consultant = await requireConsultant(userId, { approved: true });
  const now = new Date();
  const requested = 'weekly' in input ? expandWeekly(input.weekly, now) : input.startsAt.filter((date) => date > now);
  if (requested.length === 0) throw new AppError(400, 'Choose times in the future.');
  if (requested.length > 200) throw new AppError(400, 'That adds more than 200 slots at once. Choose fewer weeks or times.');
  const length = consultant.sessionMinutes * 60 * 1000;
  const first = requested[0]!;
  const last = requested[requested.length - 1]!;
  const existing = await prisma.admSlot.findMany({
    where: { consultantId: consultant.id, startsAt: { lt: new Date(last.getTime() + length) }, endsAt: { gt: first } },
    select: { startsAt: true, endsAt: true },
  });
  const taken = existing.map((slot) => [slot.startsAt.getTime(), slot.endsAt.getTime()] as const);
  const accepted: Array<{ startsAt: Date; endsAt: Date }> = [];
  let skipped = 0;
  for (const startsAt of requested) {
    const start = startsAt.getTime();
    const end = start + length;
    if (taken.some(([a, b]) => start < b && end > a)) {
      skipped += 1;
      continue;
    }
    taken.push([start, end]);
    accepted.push({ startsAt, endsAt: new Date(end) });
  }
  const created = accepted.length
    ? await prisma.admSlot.createMany({
        data: accepted.map((slot) => ({ consultantId: consultant.id, ...slot })),
        skipDuplicates: true,
      })
    : { count: 0 };
  return { added: created.count, skipped: skipped + (accepted.length - created.count) };
}

export async function removeSlot(userId: string, slotId: string) {
  const consultant = await requireConsultant(userId);
  const { count } = await prisma.admSlot.deleteMany({
    where: { id: slotId, consultantId: consultant.id, status: { in: [AdmSlotStatus.OPEN, AdmSlotStatus.BLOCKED] }, bookingId: null },
  });
  if (count === 0) throw new AppError(409, 'Only free slots can be removed. Cancel the booking first if you cannot attend.');
  return { removed: true };
}

// ---------------------------------------------------------------------------
// Bookings
// ---------------------------------------------------------------------------

const bookingInclude = {
  consultant: { select: { id: true, userId: true, displayName: true, photoUrl: true, sessionMinutes: true } },
  category: { select: { id: true, name: true, slug: true } },
  user: { select: { id: true, name: true, email: true, role: true } },
  review: { select: { rating: true, comment: true, createdAt: true, hidden: true } },
  payments: { orderBy: { createdAt: 'desc' as const }, take: 5 },
} satisfies Prisma.AdmBookingInclude;

type LoadedBooking = Prisma.AdmBookingGetPayload<{ include: typeof bookingInclude }>;

async function policyFor(booking: LoadedBooking, now = new Date()) {
  const settings = await getSettings();
  const hoursLeft = (booking.startsAt.getTime() - now.getTime()) / HOUR;
  const active = booking.status === AdmBookingStatus.CONFIRMED && hoursLeft > 0;
  return {
    canPay: booking.status === AdmBookingStatus.PENDING_PAYMENT && Boolean(booking.holdExpiresAt && booking.holdExpiresAt > now),
    canCancel: booking.status === AdmBookingStatus.PENDING_PAYMENT || active,
    refundOnCancel: active && booking.paymentStatus === AdmPaymentStatus.PAID && hoursLeft >= settings.cancellationWindowHours,
    canReschedule: active && hoursLeft >= settings.rescheduleWindowHours && booking.rescheduleCount < settings.maxReschedules,
    canReview: booking.status === AdmBookingStatus.COMPLETED && !booking.review,
    cancellationWindowHours: settings.cancellationWindowHours,
    rescheduleWindowHours: settings.rescheduleWindowHours,
    maxReschedules: settings.maxReschedules,
  };
}

async function serializeForLearner(booking: LoadedBooking) {
  return {
    id: booking.id,
    reference: booking.reference,
    status: booking.status,
    paymentStatus: booking.paymentStatus,
    price: booking.price,
    startsAt: booking.startsAt,
    endsAt: booking.endsAt,
    holdExpiresAt: booking.holdExpiresAt,
    concern: booking.concern,
    meetingUrl: booking.status === AdmBookingStatus.CONFIRMED ? booking.meetingUrl : null,
    followUp: booking.followUp,
    followUpAt: booking.followUpAt,
    rescheduleCount: booking.rescheduleCount,
    cancelledAt: booking.cancelledAt,
    cancelledBy: booking.cancelledBy,
    cancelReason: booking.cancelReason,
    consultant: { id: booking.consultant.id, displayName: booking.consultant.displayName, photoUrl: booking.consultant.photoUrl },
    category: booking.category,
    review: booking.review ? { rating: booking.review.rating, comment: booking.review.comment, createdAt: booking.review.createdAt } : null,
    refund: booking.payments.find((payment) => payment.refundAmount !== null)
      ? (({ refundAmount, refundedAt, status }) => ({ amount: refundAmount, refundedAt, status }))(
          booking.payments.find((payment) => payment.refundAmount !== null)!,
        )
      : null,
    policy: await policyFor(booking),
  };
}

function serializeForConsultant(booking: LoadedBooking) {
  return {
    id: booking.id,
    reference: booking.reference,
    status: booking.status,
    paymentStatus: booking.paymentStatus,
    price: booking.price,
    consultantEarning: booking.consultantEarning,
    startsAt: booking.startsAt,
    endsAt: booking.endsAt,
    concern: booking.concern,
    meetingUrl: booking.meetingUrl,
    followUp: booking.followUp,
    learner: { name: booking.user.name },
    category: booking.category,
    review: booking.review && !booking.review.hidden ? { rating: booking.review.rating, comment: booking.review.comment } : null,
    cancelledBy: booking.cancelledBy,
    cancelReason: booking.cancelReason,
  };
}

async function loadBooking(id: string) {
  const booking = await prisma.admBooking.findUnique({ where: { id }, include: bookingInclude });
  if (!booking) throw new AppError(404, 'Booking not found');
  return booking;
}

/** Lets go of slots held by unpaid bookings whose time ran out. */
export async function releaseExpiredHolds(now = new Date()) {
  const expired = await prisma.admBooking.findMany({
    where: { status: AdmBookingStatus.PENDING_PAYMENT, holdExpiresAt: { lt: now } },
    select: { id: true, slotId: true },
    take: 200,
  });
  for (const booking of expired) {
    await prisma.$transaction(async (db) => {
      const { count } = await db.admBooking.updateMany({
        where: { id: booking.id, status: AdmBookingStatus.PENDING_PAYMENT },
        data: { status: AdmBookingStatus.EXPIRED },
      });
      if (count === 0) return;
      await db.admSlot.updateMany({
        where: { id: booking.slotId, bookingId: booking.id, status: AdmSlotStatus.HELD },
        data: { status: AdmSlotStatus.OPEN, bookingId: null },
      });
    });
  }
  return expired.length;
}

export async function createBooking(user: Actor, input: z.infer<typeof bookingSchema>) {
  const settings = await getSettings();
  await releaseExpiredHolds();
  const now = new Date();
  const slot = await prisma.admSlot.findUnique({
    where: { id: input.slotId },
    include: { consultant: { include: { categories: true } } },
  });
  if (!slot || slot.consultant.status !== AdmConsultantStatus.APPROVED) throw new AppError(404, 'That time is no longer available.');
  if (slot.consultant.userId === user.id) throw new AppError(400, 'You cannot book yourself.');
  if (slot.startsAt.getTime() < now.getTime() + settings.minNoticeHours * HOUR) {
    throw new AppError(400, `Bookings must be made at least ${settings.minNoticeHours} hours ahead.`);
  }
  if (!slot.consultant.categories.some((entry) => entry.categoryId === input.categoryId)) {
    throw new AppError(400, 'This consultant does not offer that kind of consultation.');
  }

  const [pending, clash] = await Promise.all([
    prisma.admBooking.count({ where: { userId: user.id, status: AdmBookingStatus.PENDING_PAYMENT } }),
    prisma.admBooking.findFirst({
      where: {
        userId: user.id,
        status: { in: [AdmBookingStatus.PENDING_PAYMENT, AdmBookingStatus.CONFIRMED] },
        startsAt: { lt: slot.endsAt },
        endsAt: { gt: slot.startsAt },
      },
      select: { id: true },
    }),
  ]);
  if (pending >= MAX_PENDING_PER_LEARNER) {
    throw new AppError(409, 'You have unpaid bookings waiting. Pay for or cancel them before booking another.');
  }
  if (clash) throw new AppError(409, 'You already have a consultation at that time.');

  const free = slot.consultant.price === 0;
  const { platformFee, consultantEarning } = splitPrice(slot.consultant.price, settings.platformFeePercent);

  const booking = await prisma.$transaction(async (db) => {
    const created = await db.admBooking.create({
      data: {
        reference: newReference(),
        userId: user.id,
        consultantId: slot.consultantId,
        slotId: slot.id,
        categoryId: input.categoryId,
        concern: input.concern,
        status: free ? AdmBookingStatus.CONFIRMED : AdmBookingStatus.PENDING_PAYMENT,
        paymentStatus: free ? AdmPaymentStatus.NOT_REQUIRED : AdmPaymentStatus.UNPAID,
        price: slot.consultant.price,
        platformFee,
        consultantEarning,
        startsAt: slot.startsAt,
        endsAt: slot.endsAt,
        holdExpiresAt: free ? null : new Date(now.getTime() + settings.holdMinutes * 60 * 1000),
        meetingUrl: free ? slot.consultant.meetingUrl ?? fallbackMeetingUrl() : null,
        confirmedAt: free ? now : null,
      },
    });
    // The claim: only succeeds while the slot is still open.
    const claimed = await db.admSlot.updateMany({
      where: { id: slot.id, status: AdmSlotStatus.OPEN, bookingId: null },
      data: { status: free ? AdmSlotStatus.BOOKED : AdmSlotStatus.HELD, bookingId: created.id },
    });
    if (claimed.count !== 1) throw new AppError(409, 'Someone has just booked that time. Please choose another.', 'SLOT_TAKEN');
    return created;
  });

  if (free) await announceConfirmed(booking.id);
  return serializeForLearner(await loadBooking(booking.id));
}

export async function listMyBookings(userId: string) {
  const bookings = await prisma.admBooking.findMany({
    where: { userId },
    orderBy: { startsAt: 'desc' },
    take: 100,
    include: bookingInclude,
  });
  return Promise.all(bookings.map(serializeForLearner));
}

export async function getMyBooking(userId: string, id: string) {
  const booking = await loadBooking(id);
  if (booking.userId !== userId) throw new AppError(404, 'Booking not found');
  return serializeForLearner(booking);
}

export async function startBookingPayment(user: Actor, bookingId: string) {
  if (!paystackEnabled()) throw new AppError(503, 'Online payment is not switched on yet. Please contact us on WhatsApp to pay.');
  const settings = await getSettings();
  const booking = await loadBooking(bookingId);
  if (booking.userId !== user.id) throw new AppError(404, 'Booking not found');
  const now = new Date();
  if (booking.status !== AdmBookingStatus.PENDING_PAYMENT || !booking.holdExpiresAt || booking.holdExpiresAt <= now) {
    throw new AppError(409, 'This booking can no longer be paid for. Please book the time again.');
  }
  const payment = await prisma.$transaction(async (db) => {
    // Give the learner the full hold time on the payment page.
    await db.admBooking.update({
      where: { id: booking.id },
      data: { holdExpiresAt: new Date(now.getTime() + settings.holdMinutes * 60 * 1000) },
    });
    return db.admPayment.create({
      data: { bookingId: booking.id, reference: newReference(), amount: booking.price, gateway: PaymentGateway.PAYSTACK },
    });
  });
  const back = admissionsUrl(`/dashboard/consultations?booking=${booking.id}`);
  const transaction = await initializeTransaction({
    email: user.email,
    amountNaira: booking.price,
    reference: payment.reference,
    callbackUrl: back,
    metadata: { kind: 'admissions_consultation', bookingId: booking.id, paymentId: payment.id, cancel_action: back },
  });
  return { authorizationUrl: transaction.authorization_url, reference: payment.reference };
}

/** Applies what Paystack says about a consultation payment. Safe to repeat. */
export async function applyConsultationTransaction(transaction: PaystackTransaction) {
  const payment = await prisma.admPayment.findUnique({ where: { reference: transaction.reference } });
  if (!payment) return null;
  if (payment.status !== AdmPaymentStatus.UNPAID && payment.status !== AdmPaymentStatus.FAILED) return payment;

  if (transaction.status !== 'success') {
    if (transaction.status === 'failed') {
      await prisma.admPayment.updateMany({ where: { id: payment.id, status: AdmPaymentStatus.UNPAID }, data: { status: AdmPaymentStatus.FAILED } });
    }
    return prisma.admPayment.findUnique({ where: { id: payment.id } });
  }
  if (transaction.currency !== 'NGN' || transaction.amount < payment.amount * 100) {
    console.error('Paystack amount mismatch (admissions)', transaction.reference, transaction.amount, transaction.currency);
    notifyQuietly(
      raiseAdminAlert({
        kind: 'PAYMENT_CHECK',
        key: `check:${transaction.reference}`,
        title: 'A consultation payment needs checking',
        body: `Paystack reference ${transaction.reference} reported ${transaction.currency} ${transaction.amount / 100}, but the consultation costs ${naira(payment.amount)}. The booking was not confirmed.`,
        link: '/admissions/manage/bookings',
      }),
    );
    return payment;
  }

  const paidAt = transaction.paid_at ? new Date(transaction.paid_at) : new Date();
  const outcome = await prisma.$transaction(async (db) => {
    const marked = await db.admPayment.updateMany({
      where: { id: payment.id, status: { in: [AdmPaymentStatus.UNPAID, AdmPaymentStatus.FAILED] } },
      data: { status: AdmPaymentStatus.PAID, paidAt, channel: transaction.channel ?? null },
    });
    if (marked.count === 0) return 'already' as const;
    const booking = await db.admBooking.findUniqueOrThrow({ where: { id: payment.bookingId }, include: { consultant: true } });
    if (booking.status === AdmBookingStatus.CONFIRMED || booking.status === AdmBookingStatus.COMPLETED) {
      // A second payment for a booking that was already paid.
      await db.admBooking.update({ where: { id: booking.id }, data: { paymentStatus: AdmPaymentStatus.PAID } });
      return 'duplicate' as const;
    }
    const stillTimely = booking.startsAt > new Date();
    const mayClaim = stillTimely && (booking.status === AdmBookingStatus.PENDING_PAYMENT || booking.status === AdmBookingStatus.EXPIRED);
    const claimed = mayClaim
      ? await db.admSlot.updateMany({
          where: {
            id: booking.slotId,
            OR: [{ bookingId: booking.id }, { status: AdmSlotStatus.OPEN, bookingId: null }],
          },
          data: { status: AdmSlotStatus.BOOKED, bookingId: booking.id },
        })
      : { count: 0 };
    if (claimed.count === 1) {
      await db.admBooking.update({
        where: { id: booking.id },
        data: {
          status: AdmBookingStatus.CONFIRMED,
          paymentStatus: AdmPaymentStatus.PAID,
          confirmedAt: new Date(),
          holdExpiresAt: null,
          meetingUrl: booking.meetingUrl ?? booking.consultant.meetingUrl ?? fallbackMeetingUrl(),
        },
      });
      return 'confirmed' as const;
    }
    // Paid too late: the slot went to someone else or the booking was cancelled.
    await db.admBooking.update({
      where: { id: booking.id },
      data: { paymentStatus: AdmPaymentStatus.PAID, ...(booking.status === AdmBookingStatus.PENDING_PAYMENT ? { status: AdmBookingStatus.EXPIRED } : {}) },
    });
    return 'late' as const;
  });

  if (outcome === 'confirmed') await announceConfirmed(payment.bookingId);
  if (outcome === 'late' || outcome === 'duplicate') {
    await refundPayment(payment.id, {
      note:
        outcome === 'late'
          ? 'Automatic refund: the payment arrived after the booking had expired or the time was taken.'
          : 'Automatic refund: this booking had already been paid for.',
      byUserId: null,
    }).catch((error) => console.error('[admissions] automatic refund failed', error));
  }
  return prisma.admPayment.findUnique({ where: { id: payment.id } });
}

export async function confirmBookingPayment(user: Actor, reference: string) {
  const payment = await prisma.admPayment.findUnique({ where: { reference }, include: { booking: { select: { userId: true, id: true } } } });
  if (!payment || payment.booking.userId !== user.id) throw new AppError(404, 'Payment not found');
  if (payment.status === AdmPaymentStatus.UNPAID || payment.status === AdmPaymentStatus.FAILED) {
    await applyConsultationTransaction(await verifyTransaction(reference));
  }
  return getMyBooking(user.id, payment.booking.id);
}

async function announceConfirmed(bookingId: string) {
  const booking = await loadBooking(bookingId);
  const when = lagosDateTime(booking.startsAt);
  const consultantUser = await prisma.user.findUnique({ where: { id: booking.consultant.userId }, select: { id: true, role: true } });
  notifyQuietly(
    createNotification({
      userId: booking.user.id,
      role: booking.user.role,
      title: 'Consultation booked',
      body: `Your ${booking.category.name.toLowerCase()} session with ${booking.consultant.displayName} is confirmed for ${when} (Lagos time). The meeting link is on your consultations page.`,
      link: STUDENT_LINK,
    }),
  );
  if (consultantUser) {
    notifyQuietly(
      createNotification({
        userId: consultantUser.id,
        role: consultantUser.role,
        title: 'New consultation booked',
        body: `${booking.user.name} booked a ${booking.category.name.toLowerCase()} session for ${when} (Lagos time).`,
        link: CONSULTANT_LINK,
      }),
    );
  }
}

// ---------------------------------------------------------------------------
// Refunds
// ---------------------------------------------------------------------------

/**
 * Refunds a paid consultation payment through Paystack. Offline payments, or
 * Paystack being switched off, leave the refund marked pending for the team
 * to complete by hand.
 */
export async function refundPayment(paymentId: string, options: { amount?: number; note: string; byUserId: string | null }) {
  const payment = await prisma.admPayment.findUnique({ where: { id: paymentId } });
  if (!payment) throw new AppError(404, 'Payment not found');
  if (payment.status !== AdmPaymentStatus.PAID) throw new AppError(409, 'Only paid payments can be refunded.');
  const amount = options.amount ?? payment.amount;
  if (amount <= 0 || amount > payment.amount) throw new AppError(400, `Refund between ₦1 and ${naira(payment.amount)}.`);

  // Claim the payment first so a refund can never be sent twice.
  const claimed = await prisma.admPayment.updateMany({
    where: { id: payment.id, status: AdmPaymentStatus.PAID },
    data: { status: AdmPaymentStatus.REFUND_PENDING, refundAmount: amount, refundNote: options.note, recordedById: options.byUserId },
  });
  if (claimed.count === 0) throw new AppError(409, 'A refund for this payment has already started.');

  let status: AdmPaymentStatus = AdmPaymentStatus.REFUND_PENDING;
  if (payment.gateway === PaymentGateway.PAYSTACK && paystackEnabled()) {
    try {
      const refund = await refundTransaction(payment.reference, amount === payment.amount ? undefined : amount);
      if (refund.status === 'processed') status = AdmPaymentStatus.REFUNDED;
    } catch (error) {
      // Put it back so the team can retry.
      await prisma.admPayment.update({
        where: { id: payment.id },
        data: { status: AdmPaymentStatus.PAID, refundAmount: null, refundNote: `Refund attempt failed: ${options.note}` },
      });
      throw error;
    }
  }
  await prisma.$transaction([
    prisma.admPayment.update({
      where: { id: payment.id },
      data: { status, refundedAt: status === AdmPaymentStatus.REFUNDED ? new Date() : null },
    }),
    prisma.admBooking.update({ where: { id: payment.bookingId }, data: { paymentStatus: status } }),
  ]);

  const booking = await loadBooking(payment.bookingId);
  notifyQuietly(
    createNotification({
      userId: booking.user.id,
      role: booking.user.role,
      title: 'Refund started',
      body: `We have started a refund of ${naira(amount)} for your consultation with ${booking.consultant.displayName}. Paystack refunds usually reach your account within a few working days.`,
      link: STUDENT_LINK,
    }),
  );
  return { status, amount };
}

/** Marks a pending refund as completed (for refunds finished by hand). */
export async function markRefunded(paymentId: string, byUserId: string) {
  const payment = await prisma.admPayment.findUnique({ where: { id: paymentId } });
  if (!payment || payment.status !== AdmPaymentStatus.REFUND_PENDING) throw new AppError(409, 'This payment has no refund waiting.');
  await prisma.$transaction([
    prisma.admPayment.update({ where: { id: paymentId }, data: { status: AdmPaymentStatus.REFUNDED, refundedAt: new Date(), recordedById: byUserId } }),
    prisma.admBooking.update({ where: { id: payment.bookingId }, data: { paymentStatus: AdmPaymentStatus.REFUNDED } }),
  ]);
  return { status: AdmPaymentStatus.REFUNDED };
}

// ---------------------------------------------------------------------------
// Cancelling, rescheduling, finishing
// ---------------------------------------------------------------------------

type CancelBy = 'LEARNER' | 'CONSULTANT' | 'ADMIN';

async function cancel(booking: LoadedBooking, by: CancelBy, reason: string | null, options: { refund: boolean; byUserId: string }) {
  const now = new Date();
  await prisma.$transaction(async (db) => {
    const { count } = await db.admBooking.updateMany({
      where: { id: booking.id, status: { in: [AdmBookingStatus.PENDING_PAYMENT, AdmBookingStatus.CONFIRMED] } },
      data: { status: AdmBookingStatus.CANCELLED, cancelledAt: now, cancelledBy: by, cancelReason: reason, holdExpiresAt: null },
    });
    if (count === 0) throw new AppError(409, 'This booking can no longer be cancelled.');
    // A future slot goes back on sale; one the consultant cancelled stays closed.
    await db.admSlot.updateMany({
      where: { id: booking.slotId, bookingId: booking.id },
      data:
        by === 'CONSULTANT' || booking.startsAt <= now
          ? { status: AdmSlotStatus.BLOCKED, bookingId: null }
          : { status: AdmSlotStatus.OPEN, bookingId: null },
    });
  });

  let refund: { status: AdmPaymentStatus; amount: number } | null = null;
  if (options.refund && booking.paymentStatus === AdmPaymentStatus.PAID) {
    const paid = booking.payments.find((payment) => payment.status === AdmPaymentStatus.PAID);
    if (paid) {
      refund = await refundPayment(paid.id, { note: `Cancelled by ${by.toLowerCase()}${reason ? `: ${reason}` : ''}`, byUserId: options.byUserId }).catch(
        (error) => {
          console.error('[admissions] refund after cancellation failed', error);
          notifyQuietly(
            raiseAdminAlert({
              kind: 'REFUND_FAILED',
              key: `refund:${booking.reference}`,
              title: 'A consultation refund failed',
              body: `Booking ${booking.reference} was cancelled but the refund could not be started. Please refund it from Admissions → Bookings.`,
              link: '/admissions/manage/bookings',
            }),
          );
          return null;
        },
      );
    }
  }

  const when = lagosDateTime(booking.startsAt);
  if (by !== 'LEARNER') {
    notifyQuietly(
      createNotification({
        userId: booking.user.id,
        role: booking.user.role,
        title: 'Consultation cancelled',
        body: `Your session with ${booking.consultant.displayName} on ${when} was cancelled${reason ? ` (${reason})` : ''}.${booking.paymentStatus === AdmPaymentStatus.PAID ? ' You will get a full refund.' : ''}`,
        link: STUDENT_LINK,
      }),
    );
  }
  if (by !== 'CONSULTANT' && booking.status === AdmBookingStatus.CONFIRMED) {
    const consultantUser = await prisma.user.findUnique({ where: { id: booking.consultant.userId }, select: { id: true, role: true } });
    if (consultantUser) {
      notifyQuietly(
        createNotification({
          userId: consultantUser.id,
          role: consultantUser.role,
          title: 'Consultation cancelled',
          body: `${booking.user.name}'s session on ${when} was cancelled${by === 'ADMIN' ? ' by the admissions team' : ''}.`,
          link: CONSULTANT_LINK,
        }),
      );
    }
  }
  return refund;
}

export async function cancelMyBooking(user: Actor, bookingId: string, reason: string | null) {
  const booking = await loadBooking(bookingId);
  if (booking.userId !== user.id) throw new AppError(404, 'Booking not found');
  const policy = await policyFor(booking);
  if (!policy.canCancel) throw new AppError(409, 'This booking can no longer be cancelled.');
  const refund = await cancel(booking, 'LEARNER', reason, { refund: policy.refundOnCancel, byUserId: user.id });
  return { booking: await getMyBooking(user.id, bookingId), refund, refundEligible: policy.refundOnCancel };
}

export async function rescheduleMyBooking(user: Actor, bookingId: string, newSlotId: string) {
  const settings = await getSettings();
  const booking = await loadBooking(bookingId);
  if (booking.userId !== user.id) throw new AppError(404, 'Booking not found');
  const policy = await policyFor(booking);
  if (!policy.canReschedule) {
    throw new AppError(
      409,
      booking.rescheduleCount >= settings.maxReschedules
        ? `A booking can be moved at most ${settings.maxReschedules} times.`
        : `Sessions can be moved up to ${settings.rescheduleWindowHours} hours before they start.`,
    );
  }
  const slot = await prisma.admSlot.findUnique({ where: { id: newSlotId } });
  if (!slot || slot.consultantId !== booking.consultantId) throw new AppError(404, 'That time is not available with this consultant.');
  if (slot.startsAt.getTime() < Date.now() + settings.minNoticeHours * HOUR) {
    throw new AppError(400, `Choose a time at least ${settings.minNoticeHours} hours from now.`);
  }
  const oldStart = booking.startsAt;
  await prisma.$transaction(async (db) => {
    // Free the old slot first (a booking holds one slot at a time); if the new
    // slot cannot be claimed the whole move rolls back.
    await db.admSlot.updateMany({
      where: { id: booking.slotId, bookingId: booking.id },
      data: { status: AdmSlotStatus.OPEN, bookingId: null },
    });
    const claimed = await db.admSlot.updateMany({
      where: { id: slot.id, status: AdmSlotStatus.OPEN, bookingId: null },
      data: { status: AdmSlotStatus.BOOKED, bookingId: booking.id },
    });
    if (claimed.count !== 1) throw new AppError(409, 'Someone has just booked that time. Please choose another.', 'SLOT_TAKEN');
    const moved = await db.admBooking.updateMany({
      where: { id: booking.id, status: AdmBookingStatus.CONFIRMED, rescheduleCount: booking.rescheduleCount },
      data: {
        slotId: slot.id,
        startsAt: slot.startsAt,
        endsAt: slot.endsAt,
        rescheduleCount: { increment: 1 },
        reminder24SentAt: null,
        reminder1SentAt: null,
      },
    });
    if (moved.count !== 1) throw new AppError(409, 'This booking changed while you were moving it. Please refresh and try again.');
  });
  const consultantUser = await prisma.user.findUnique({ where: { id: booking.consultant.userId }, select: { id: true, role: true } });
  if (consultantUser) {
    notifyQuietly(
      createNotification({
        userId: consultantUser.id,
        role: consultantUser.role,
        title: 'Consultation moved',
        body: `${booking.user.name} moved their session from ${lagosDateTime(oldStart)} to ${lagosDateTime(slot.startsAt)} (Lagos time).`,
        link: CONSULTANT_LINK,
      }),
    );
  }
  return getMyBooking(user.id, bookingId);
}

export async function reviewMyBooking(user: Actor, bookingId: string, input: z.infer<typeof reviewSchema>) {
  const booking = await loadBooking(bookingId);
  if (booking.userId !== user.id) throw new AppError(404, 'Booking not found');
  if (booking.status !== AdmBookingStatus.COMPLETED) throw new AppError(409, 'You can review a consultation after it has taken place.');
  if (booking.review) throw new AppError(409, 'You have already reviewed this consultation.');
  await prisma.$transaction(async (db) => {
    await db.admReview.create({
      data: { bookingId, userId: user.id, consultantId: booking.consultantId, rating: input.rating, comment: input.comment ?? null },
    });
    await refreshRating(db, booking.consultantId);
  });
  return getMyBooking(user.id, bookingId);
}

export async function refreshRating(db: Prisma.TransactionClient | typeof prisma, consultantId: string) {
  const stats = await db.admReview.aggregate({ where: { consultantId, hidden: false }, _avg: { rating: true }, _count: true });
  await db.admConsultant.update({
    where: { id: consultantId },
    data: { ratingAvg: Math.round((stats._avg.rating ?? 0) * 100) / 100, ratingCount: stats._count },
  });
}

// Consultant side ------------------------------------------------------------

export async function listConsultantBookings(userId: string, scope: 'upcoming' | 'past' | 'all') {
  const consultant = await requireConsultant(userId);
  const now = new Date();
  const where: Prisma.AdmBookingWhereInput = {
    consultantId: consultant.id,
    status: { not: AdmBookingStatus.PENDING_PAYMENT },
    ...(scope === 'upcoming' ? { endsAt: { gt: now }, status: AdmBookingStatus.CONFIRMED } : {}),
    ...(scope === 'past' ? { OR: [{ endsAt: { lte: now } }, { status: { in: [AdmBookingStatus.COMPLETED, AdmBookingStatus.CANCELLED, AdmBookingStatus.NO_SHOW] } }] } : {}),
  };
  const bookings = await prisma.admBooking.findMany({
    where,
    orderBy: { startsAt: scope === 'upcoming' ? 'asc' : 'desc' },
    take: 200,
    include: bookingInclude,
  });
  return bookings.map(serializeForConsultant);
}

async function consultantBooking(userId: string, bookingId: string) {
  const consultant = await requireConsultant(userId);
  const booking = await loadBooking(bookingId);
  if (booking.consultantId !== consultant.id) throw new AppError(404, 'Booking not found');
  return booking;
}

export async function completeBooking(userId: string, bookingId: string, followUp: string | null) {
  const booking = await consultantBooking(userId, bookingId);
  if (booking.startsAt > new Date()) throw new AppError(409, 'You can mark a session complete once it has started.');
  const { count } = await prisma.admBooking.updateMany({
    where: { id: bookingId, status: AdmBookingStatus.CONFIRMED },
    data: { status: AdmBookingStatus.COMPLETED, completedAt: new Date(), ...(followUp ? { followUp, followUpAt: new Date() } : {}) },
  });
  if (count === 0) throw new AppError(409, 'Only confirmed sessions can be completed.');
  notifyQuietly(
    createNotification({
      userId: booking.user.id,
      role: booking.user.role,
      title: 'How was your consultation?',
      body: `${booking.consultant.displayName} marked your session complete${followUp ? ' and left you written guidance' : ''}. You can leave a review on your consultations page.`,
      link: STUDENT_LINK,
    }),
  );
  return serializeForConsultant(await loadBooking(bookingId));
}

export async function saveFollowUp(userId: string, bookingId: string, followUp: string) {
  const booking = await consultantBooking(userId, bookingId);
  if (booking.status !== AdmBookingStatus.COMPLETED) throw new AppError(409, 'Add guidance after completing the session.');
  await prisma.admBooking.update({ where: { id: bookingId }, data: { followUp, followUpAt: new Date() } });
  notifyQuietly(
    createNotification({
      userId: booking.user.id,
      role: booking.user.role,
      title: 'New guidance from your consultant',
      body: `${booking.consultant.displayName} added written guidance to your consultation.`,
      link: STUDENT_LINK,
    }),
  );
  return serializeForConsultant(await loadBooking(bookingId));
}

export async function markNoShow(userId: string, bookingId: string) {
  const booking = await consultantBooking(userId, bookingId);
  if (booking.startsAt.getTime() + 15 * 60 * 1000 > Date.now()) {
    throw new AppError(409, 'Wait at least 15 minutes after the start time before marking a no-show.');
  }
  const { count } = await prisma.admBooking.updateMany({
    where: { id: bookingId, status: AdmBookingStatus.CONFIRMED },
    data: { status: AdmBookingStatus.NO_SHOW },
  });
  if (count === 0) throw new AppError(409, 'Only confirmed sessions can be marked as a no-show.');
  return serializeForConsultant(await loadBooking(bookingId));
}

export async function consultantCancel(userId: string, bookingId: string, reason: string) {
  const booking = await consultantBooking(userId, bookingId);
  if (booking.status !== AdmBookingStatus.CONFIRMED || booking.startsAt <= new Date()) {
    throw new AppError(409, 'Only upcoming confirmed sessions can be cancelled.');
  }
  // When the consultant cancels, the learner always gets their money back.
  await cancel(booking, 'CONSULTANT', reason, { refund: true, byUserId: userId });
  return serializeForConsultant(await loadBooking(bookingId));
}

export async function setMeetingUrl(userId: string, bookingId: string, meetingUrl: string) {
  const booking = await consultantBooking(userId, bookingId);
  if (booking.status !== AdmBookingStatus.CONFIRMED) throw new AppError(409, 'Only confirmed sessions have a meeting link.');
  await prisma.admBooking.update({ where: { id: bookingId }, data: { meetingUrl } });
  return serializeForConsultant(await loadBooking(bookingId));
}

// Admin side ----------------------------------------------------------------

export async function adminCancelBooking(byUserId: string, bookingId: string, reason: string, refund: boolean) {
  const booking = await loadBooking(bookingId);
  if (booking.status !== AdmBookingStatus.CONFIRMED && booking.status !== AdmBookingStatus.PENDING_PAYMENT) {
    throw new AppError(409, 'Only pending or confirmed bookings can be cancelled.');
  }
  const result = await cancel(booking, 'ADMIN', reason, { refund, byUserId });
  return { refund: result };
}

// ---------------------------------------------------------------------------
// Reminders (run by the sweeper)
// ---------------------------------------------------------------------------

export async function sendConsultationReminders(now = new Date()) {
  let sent = 0;
  const windows = [
    { field: 'reminder24SentAt' as const, within: 24 * HOUR, minLead: 2 * HOUR, label: 'tomorrow' },
    { field: 'reminder1SentAt' as const, within: HOUR, minLead: 0, label: 'in about an hour' },
  ];
  for (const window of windows) {
    const due = await prisma.admBooking.findMany({
      where: {
        status: AdmBookingStatus.CONFIRMED,
        startsAt: { gt: new Date(now.getTime() + window.minLead), lte: new Date(now.getTime() + window.within) },
        [window.field]: null,
      },
      take: 100,
      include: bookingInclude,
    });
    for (const booking of due) {
      // Claim the reminder so two servers never both send it.
      const { count } = await prisma.admBooking.updateMany({
        where: { id: booking.id, [window.field]: null },
        data: { [window.field]: now },
      });
      if (count === 0) continue;
      // A session booked within the day gets only the one-hour reminder.
      if (window.field === 'reminder24SentAt' && booking.confirmedAt && booking.startsAt.getTime() - booking.confirmedAt.getTime() < 24 * HOUR) {
        continue;
      }
      const when = lagosDateTime(booking.startsAt);
      const soon = window.field === 'reminder1SentAt';
      notifyQuietly(
        createNotification({
          userId: booking.user.id,
          role: booking.user.role,
          title: soon ? 'Your consultation starts soon' : 'Consultation reminder',
          body: `Your session with ${booking.consultant.displayName} is ${soon ? 'in about an hour' : 'coming up'}: ${when} (Lagos time). The meeting link is on your consultations page.`,
          link: STUDENT_LINK,
        }),
      );
      const consultantUser = await prisma.user.findUnique({ where: { id: booking.consultant.userId }, select: { id: true, role: true } });
      if (consultantUser) {
        notifyQuietly(
          createNotification({
            userId: consultantUser.id,
            role: consultantUser.role,
            title: soon ? 'Consultation starts soon' : 'Consultation reminder',
            body: `Your session with ${booking.user.name} is ${soon ? 'in about an hour' : 'coming up'}: ${when} (Lagos time).`,
            link: CONSULTANT_LINK,
          }),
        );
      }
      sent += 1;
    }
  }
  return sent;
}

export async function runConsultationSweep() {
  const expired = await releaseExpiredHolds();
  const reminders = await sendConsultationReminders();
  return { expired, reminders };
}
