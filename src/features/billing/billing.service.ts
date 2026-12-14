import crypto from 'crypto';
import {
  PaymentGateway,
  PlanProduct,
  PlanPurchaseStatus,
  QuizAttemptStatus,
  Prisma,
  Role,
} from '@prisma/client';
import { env } from '../../config/env';
import { AppError } from '../../lib/http';
import { prisma } from '../../lib/prisma';
import { naira } from '../../lib/pricing';
import { applyConsultationTransaction, isAdmissionsReference } from '../admissions/consult.service';
import { raiseAdminAlert } from '../alerts/alerts.service';
import { createNotification } from '../notifications/notification.service';
import { AuditCategory, recordActivity } from '../audit/audit.service';
import { ProductEvent, eventAction, trackEvent } from '../metrics/events';
import { assertDetailsComplete } from './checkout-details';
import { bringBonusesForward, currentEnds, lockPlan, rewardInviter, takeBackReward } from './pro-bonus';
import { findAccount } from '../auth/find-account';
import { whyProSeen } from './why-pro';
import { eventOffer, withOffer } from '../mock-events/offer';
import { addDays, getPlanRow, getRules, listProducts, priceOf } from './plans';
import {
  initializeTransaction,
  paystackEnabled,
  verifyTransaction,
  type PaystackTransaction,
} from './paystack';

type BillingUser = { id: string; email: string; role: Role };

// Lagos is UTC+1 all year (no daylight saving).
const LAGOS_OFFSET = '+01:00';
const LAGOS_OFFSET_MS = 60 * 60 * 1000;

// Today in Lagos as "YYYY-MM-DD" (the same day the Daily and streaks use).
function lagosToday() {
  return new Date(Date.now() + LAGOS_OFFSET_MS).toISOString().slice(0, 10);
}

function lagosDayStart() {
  return new Date(`${lagosToday()}T00:00:00${LAGOS_OFFSET}`);
}

function lagosMonthStart() {
  return new Date(`${lagosToday().slice(0, 7)}-01T00:00:00${LAGOS_OFFSET}`);
}

function lagosDate(date: Date) {
  return date.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Africa/Lagos' });
}

// ---------------------------------------------------------------------------
// Plan status and free-plan limits
// ---------------------------------------------------------------------------

export type SubscriptionStatus = 'NONE' | 'ACTIVE' | 'GRACE' | 'EXPIRED' | 'CANCELLED';

type PaidPurchase = {
  product: PlanProduct;
  startsAt: Date | null;
  endsAt: Date | null;
  paidAt: Date | null;
  refundedAt: Date | null;
};

/** Free days from an invite, a school's code or an ambassador's Pro. */
type FreeDays = { startsAt: Date; endsAt: Date; cancelledAt: Date | null; source?: string };

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Where a learner's subscription stands, worked out from their payments:
 *   ACTIVE     a payment covers today
 *   GRACE      the last one ran out less than `graceDays` ago: still Pro
 *   EXPIRED    it ran out longer ago: back on the free plan
 *   CANCELLED  the latest payment was refunded
 *   NONE       never paid
 * Free days from an invite are Pro too (ACTIVE, with `free` true while they
 * are running), but they have no grace days and leave no "expired" plan.
 * Nothing is deleted when a plan ends: scores and history stay as they are.
 */
export function subscriptionOf(purchases: PaidPurchase[], graceDays: number, now = new Date(), freeDays: FreeDays[] = []) {
  const live = purchases.filter(
    (purchase): purchase is PaidPurchase & { startsAt: Date; endsAt: Date } =>
      !purchase.refundedAt && purchase.startsAt !== null && purchase.endsAt !== null,
  );
  const free = freeDays.filter((bonus) => !bonus.cancelledAt);
  const lastEnd = (rows: Array<{ endsAt: Date }>) =>
    rows.reduce<Date | null>((latest, row) => (!latest || row.endsAt > latest ? row.endsAt : latest), null);

  const covers = (row: { startsAt: Date; endsAt: Date }) => row.startsAt <= now && row.endsAt > now;
  const active = live.find(covers);
  if (active || free.some(covers)) {
    return {
      plan: 'PRO' as const,
      status: 'ACTIVE' as SubscriptionStatus,
      product: active?.product ?? null,
      // The end of all of it, including a plan or free days queued after this one.
      proUntil: lastEnd([...live, ...free].filter((row) => row.endsAt > now)),
      graceUntil: null as Date | null,
      free: !active,
      // Where the free time running now came from.
      freeFrom: active ? null : (free.find(covers)?.source ?? null),
    };
  }

  const ended = live.filter((purchase) => purchase.endsAt <= now);
  const endedAt = lastEnd(ended);
  // Free days that followed the paid time already gave longer than grace would.
  const followedByFree = Boolean(endedAt && free.some((bonus) => bonus.endsAt <= now && bonus.endsAt > endedAt));
  const graceUntil = endedAt && !followedByFree ? new Date(endedAt.getTime() + graceDays * DAY_MS) : null;
  if (endedAt && graceUntil && now < graceUntil) {
    const last = ended.find((purchase) => purchase.endsAt.getTime() === endedAt.getTime())!;
    return { plan: 'PRO' as const, status: 'GRACE' as SubscriptionStatus, product: last.product, proUntil: endedAt, graceUntil, free: false, freeFrom: null };
  }

  const latest = [...purchases].sort((a, b) => (b.paidAt?.getTime() ?? 0) - (a.paidAt?.getTime() ?? 0))[0];
  const status: SubscriptionStatus = !latest ? 'NONE' : latest.refundedAt ? 'CANCELLED' : endedAt ? 'EXPIRED' : 'NONE';
  return { plan: 'FREE' as const, status, product: null, proUntil: null as Date | null, graceUntil: null as Date | null, free: false, freeFrom: null };
}

/** The learner's plan right now. Pro includes the grace days after a plan ends. */
export async function getPlan(userId: string, now = new Date()) {
  const [rules, freeDays, purchases] = await Promise.all([
    getRules(),
    prisma.proBonus.findMany({ where: { userId, cancelledAt: null }, select: { startsAt: true, endsAt: true, cancelledAt: true, source: true } }),
    prisma.planPurchase.findMany({
      where: { userId, status: PlanPurchaseStatus.PAID },
      orderBy: { paidAt: 'desc' },
      take: 30,
      select: { product: true, startsAt: true, endsAt: true, paidAt: true, refundedAt: true },
    }),
  ]);
  return subscriptionOf(purchases, rules.graceDays, now, freeDays);
}

// Only learner accounts have limits; teachers and admins try quizzes freely.
function hasLimits(role: Role) {
  return role === Role.STUDENT || role === Role.PARENT;
}

async function getUsage(userId: string) {
  const [quizzesToday, utmePapersThisMonth] = await Promise.all([
    prisma.quizAttempt.count({
      where: {
        userId,
        startedAt: { gte: lagosDayStart() },
        isDaily: false,
        isUtme: false,
        arenaEntry: { is: null },
        mockEntry: { is: null },
        // A quiz uses a free one from its first answer (answers are saved as
        // they are chosen), so opening a quiz and leaving costs nothing.
        answers: { not: Prisma.DbNull },
        // An Incomplete quiz is handed back: it does not use up a free one.
        status: { not: QuizAttemptStatus.INCOMPLETE },
      },
    }),
    prisma.quizAttempt.count({
      where: {
        userId,
        isUtme: true,
        answers: { not: Prisma.DbNull },
        startedAt: { gte: lagosMonthStart() },
        status: { not: QuizAttemptStatus.INCOMPLETE },
      },
    }),
  ]);
  return { quizzesToday, utmePapersThisMonth };
}

/**
 * Stops a free learner who has used up today's quizzes or this month's UTME
 * paper. Called before a quiz is created; Arena and the Daily never come here.
 */
export async function assertCanStartQuiz(user: { id: string; role: Role }, options: { utme: boolean }) {
  if (!hasLimits(user.role)) return;
  const { plan } = await getPlan(user.id);
  if (plan === 'PRO') return;

  const [usage, rules] = await Promise.all([getUsage(user.id), getRules()]);
  const limitHit = (limit: 'utme_paper' | 'daily_quizzes', used: number) =>
    trackEvent({
      user,
      event: ProductEvent.FREE_LIMIT_HIT,
      summary:
        limit === 'utme_paper'
          ? 'Hit the free limit: this month’s UTME paper is used'
          : `Hit the free limit: ${used} quizzes today`,
      metadata: { limit, used },
    });
  if (options.utme && usage.utmePapersThisMonth >= rules.utmePapersPerMonth) {
    limitHit('utme_paper', usage.utmePapersThisMonth);
    throw new AppError(
      402,
      'You have used this month’s free UTME paper. Upgrade to Pro for unlimited full papers, or try again next month.',
      'PLAN_LIMIT',
    );
  }
  if (!options.utme && usage.quizzesToday >= rules.quizzesPerDay) {
    limitHit('daily_quizzes', usage.quizzesToday);
    throw new AppError(
      402,
      `You have used your ${rules.quizzesPerDay} free quizzes for today. Upgrade to Pro for unlimited practice, or come back tomorrow.`,
      'PLAN_LIMIT',
    );
  }
}

/** Everything the learner's Plan page needs. */
export async function getMyBilling(user: BillingUser) {
  const [plan, whyPro, usage, rules, plans, offer, purchases] = await Promise.all([
    getPlan(user.id),
    whyProSeen(user.id),
    getUsage(user.id),
    getRules(),
    listProducts(),
    eventOffer(user.id),
    prisma.planPurchase.findMany({
      where: { userId: user.id, status: PlanPurchaseStatus.PAID },
      orderBy: { paidAt: 'desc' },
      take: 20,
      select: {
        id: true,
        product: true,
        amount: true,
        gateway: true,
        channel: true,
        reference: true,
        paidAt: true,
        startsAt: true,
        endsAt: true,
        refundedAt: true,
      },
    }),
  ]);
  return {
    ...plan,
    limited: hasLimits(user.role) && plan.plan === 'FREE',
    limits: { quizzesPerDay: rules.quizzesPerDay, utmePapersPerMonth: rules.utmePapersPerMonth },
    graceDays: rules.graceDays,
    whyPro,
    usage,
    products: plans.map((product) => withOffer(product, offer)),
    eventOffer: offer && { event: offer.event, endsAt: offer.endsAt },
    onlinePayment: paystackEnabled(),
    purchases,
  };
}

// ---------------------------------------------------------------------------
// Buying
// ---------------------------------------------------------------------------

function newReference(prefix: string) {
  return `${prefix}-${Date.now().toString(36)}-${crypto.randomBytes(6).toString('hex')}`.toUpperCase();
}

/** Starts a Paystack payment and returns the page to send the learner to. */
export async function startCheckout(user: BillingUser, product: PlanProduct) {
  if (!hasLimits(user.role)) {
    throw new AppError(403, 'Plans are for learner accounts.');
  }
  if (!paystackEnabled()) {
    throw new AppError(503, 'Online payment is not switched on yet. Please contact us on WhatsApp to pay.');
  }

  // Department and WhatsApp number first: checkout cannot open without them.
  await assertDetailsComplete(user.id);
  const plan = await getPlanRow(product);
  if (!plan.active) {
    throw new AppError(400, `${plan.name} is no longer on sale. Please choose one of the current plans.`);
  }
  // The amount always comes from the plan, or a live event's offer, never from the request.
  const offer = await eventOffer(user.id);
  const offered = offer && offer.product === product && offer.price < priceOf(plan) ? offer : null;
  const amount = offered?.price ?? priceOf(plan);
  const purchase = await prisma.planPurchase.create({
    data: {
      userId: user.id,
      product,
      amount,
      days: plan.days,
      offerEventId: offered?.eventId ?? null,
      reference: newReference('DL'),
      gateway: PaymentGateway.PAYSTACK,
    },
  });

  const transaction = await initializeTransaction({
    email: user.email,
    amountNaira: amount,
    reference: purchase.reference,
    // Paystack adds ?reference=... when it sends the learner back.
    callbackUrl: `${env.FRONTEND_URL.replace(/\/+$/, '')}/student/plan`,
    metadata: { purchaseId: purchase.id, product, cancel_action: `${env.FRONTEND_URL.replace(/\/+$/, '')}/student/plan` },
  });

  trackEvent({
    user,
    event: ProductEvent.CHECKOUT_STARTED,
    entityType: 'PLAN_PURCHASE',
    entityId: purchase.id,
    summary: `Started paying for ${plan.name} (${naira(amount)})`,
    metadata: { product, amount, reference: purchase.reference },
  });
  return { authorizationUrl: transaction.authorization_url, reference: purchase.reference };
}

/**
 * Turns on Pro for a paid purchase, starting when the learner's current Pro
 * ends (or now). Safe to call more than once for the same purchase: the
 * webhook and the learner's return to the site can both arrive.
 */
async function activatePurchase(
  purchaseId: string,
  paid: { channel?: string | null; paidAt?: Date },
) {
  return prisma.$transaction(async (db) => {
    const purchase = await db.planPurchase.findUnique({ where: { id: purchaseId } });
    if (!purchase) return null;
    // One activation at a time per learner, so two passes never overlap.
    await lockPlan(db, purchase.userId);

    const fresh = await db.planPurchase.findUnique({ where: { id: purchaseId } });
    if (!fresh || fresh.status === PlanPurchaseStatus.PAID) return { purchase: fresh, activated: false };

    const now = new Date();
    const [current, plan, rules] = await Promise.all([
      currentEnds(db, fresh.userId, now),
      getPlanRow(fresh.product),
      getRules(),
    ]);
    const days = fresh.days ?? plan.days;
    // A renewal (monthly to 3-month, say) starts when the current period ends,
    // free days included.
    const startsAt = current.last ?? now;
    // Paid before the first class cycle: Pro is on at once, and the days are
    // counted from the cycle start.
    const countFrom =
      !current.paid && rules.cycleStartsAt && rules.cycleStartsAt > startsAt ? rules.cycleStartsAt : startsAt;
    const endsAt = addDays(countFrom, days);

    const updated = await db.planPurchase.update({
      where: { id: purchaseId },
      data: {
        status: PlanPurchaseStatus.PAID,
        channel: paid.channel ?? fresh.channel,
        paidAt: paid.paidAt ?? now,
        startsAt,
        endsAt,
        days,
      },
    });
    return { purchase: updated, activated: true };
  });
}

async function announce(purchaseId: string) {
  const purchase = await prisma.planPurchase.findUnique({
    where: { id: purchaseId },
    include: { user: { select: { id: true, name: true, email: true, role: true } } },
  });
  if (!purchase?.endsAt) return;
  const { name } = await getPlanRow(purchase.product);
  // The device is the one the learner paid from: Paystack's webhook is not it.
  const checkout = await prisma.auditLog.findFirst({
    where: { action: eventAction(ProductEvent.CHECKOUT_STARTED), entityId: purchase.id },
    select: { userAgent: true, ipAddress: true },
  });
  const earlier = await prisma.planPurchase.count({
    where: { userId: purchase.userId, status: PlanPurchaseStatus.PAID, id: { not: purchase.id }, paidAt: { lt: purchase.paidAt ?? new Date() } },
  });
  trackEvent({
    user: purchase.user,
    event: ProductEvent.PAYMENT_SUCCEEDED,
    entityType: 'PLAN_PURCHASE',
    entityId: purchase.id,
    summary: `Paid ${naira(purchase.amount)} for ${name}${earlier > 0 ? ' (renewal)' : ''}`,
    metadata: {
      product: purchase.product,
      amount: purchase.amount,
      gateway: purchase.gateway,
      renewal: earlier > 0,
      reference: purchase.reference,
    },
    userAgent: checkout?.userAgent ?? null,
    ipAddress: checkout?.ipAddress ?? null,
  });
  await createNotification({
    userId: purchase.user.id,
    role: purchase.user.role,
    title: 'Pro is on',
    body: `Thank you! Your ${name} (${naira(purchase.amount)}) is active until ${lagosDate(purchase.endsAt)}. Unlimited quizzes, full UTME papers and live classes are now open. Tap to see your class times.`,
    link: '/student/classes',
  }).catch((error) => console.error('Could not send the payment notification', error));
}

/** Applies what Paystack says about a payment. Returns the purchase, if ours. */
async function applyTransaction(transaction: PaystackTransaction) {
  const purchase = await prisma.planPurchase.findUnique({ where: { reference: transaction.reference } });
  if (!purchase) return null;
  if (purchase.status === PlanPurchaseStatus.PAID) return purchase;

  if (transaction.status !== 'success') {
    if (transaction.status === 'failed') {
      await prisma.planPurchase.updateMany({
        where: { id: purchase.id, status: PlanPurchaseStatus.PENDING },
        data: { status: PlanPurchaseStatus.FAILED },
      });
    }
    return prisma.planPurchase.findUnique({ where: { id: purchase.id } });
  }

  // Never trust a payment for less than the price we asked for.
  if (transaction.currency !== 'NGN' || transaction.amount < purchase.amount * 100) {
    console.error('Paystack amount mismatch', transaction.reference, transaction.amount, transaction.currency);
    await raiseAdminAlert({
      kind: 'PAYMENT_CHECK',
      key: `check:${transaction.reference}`,
      title: 'A payment needs checking',
      body: `Paystack reference ${transaction.reference} reported ${transaction.currency} ${transaction.amount / 100}, but the plan costs ${naira(purchase.amount)}. Pro was not switched on.`,
      link: '/admin/payments',
    }).catch(() => undefined);
    return purchase;
  }

  const result = await activatePurchase(purchase.id, {
    channel: transaction.channel ?? null,
    paidAt: transaction.paid_at ? new Date(transaction.paid_at) : undefined,
  });
  if (result?.activated) {
    void announce(purchase.id);
    await rewardInviter(purchase.userId);
  }
  return result?.purchase ?? purchase;
}

/** Called when Paystack sends the learner back: asks Paystack how it went. */
export async function confirmCheckout(user: BillingUser, reference: string) {
  const purchase = await prisma.planPurchase.findUnique({ where: { reference } });
  if (!purchase || purchase.userId !== user.id) {
    throw new AppError(404, 'Payment not found');
  }
  const updated =
    purchase.status === PlanPurchaseStatus.PAID ? purchase : await applyTransaction(await verifyTransaction(reference));
  return {
    status: updated?.status ?? purchase.status,
    product: purchase.product,
    endsAt: updated?.endsAt ?? null,
  };
}

/** Paystack's webhook: a signed "charge.success" event. */
export async function handlePaystackEvent(event: { event?: string; data?: { reference?: string } }) {
  if (event.event !== 'charge.success' || !event.data?.reference) return;
  // Re-check with Paystack rather than trusting the event body alone.
  const transaction = await verifyTransaction(event.data.reference);
  // Admissions consultation payments share the webhook ("ADM-" references).
  if (isAdmissionsReference(transaction.reference)) {
    await applyConsultationTransaction(transaction);
    return;
  }
  await applyTransaction(transaction);
}

// ---------------------------------------------------------------------------
// Admin
// ---------------------------------------------------------------------------

/** A bank reference as stored: capitals, no spaces, so the same one always matches. */
export function normaliseBankReference(reference: string) {
  return reference.replace(/\s+/g, '').toUpperCase();
}

/**
 * A bank transfer, cash or lesson-centre sale, confirmed by an admin. The
 * bank's reference is required and can only ever be recorded once.
 */
export async function recordOfflinePurchase(
  admin: BillingUser,
  input: { email: string; product: PlanProduct; bankReference: string; amount?: number; note?: string },
) {
  const learner = await findAccount({ email: input.email.trim().toLowerCase() });
  if (!learner || !hasLimits(learner.role)) {
    throw new AppError(404, 'No learner account uses that email.');
  }

  const bankReference = normaliseBankReference(input.bankReference);
  if (bankReference.length < 4) {
    throw new AppError(400, 'Enter the bank reference for this payment (at least 4 characters).');
  }
  const batch = await prisma.proCodeBatch.findUnique({ where: { bankReference }, select: { buyer: true } });
  if (batch) {
    throw new AppError(409, `Bank reference ${bankReference} was already recorded for the Pro codes sold to ${batch.buyer}. Nothing was added.`, 'DUPLICATE_REFERENCE');
  }
  const duplicate = () =>
    prisma.planPurchase
      .findUnique({ where: { bankReference }, include: { user: { select: { name: true } } } })
      .then(
        (existing) =>
          new AppError(
            409,
            existing
              ? `Bank reference ${bankReference} was already recorded for ${existing.user.name} on ${lagosDate(existing.createdAt)}. Nothing was added.`
              : `Bank reference ${bankReference} was already recorded. Nothing was added.`,
            'DUPLICATE_REFERENCE',
          ),
      );
  if (await prisma.planPurchase.count({ where: { bankReference } })) throw await duplicate();

  const plan = await getPlanRow(input.product);
  const purchase = await prisma.planPurchase
    .create({
      data: {
        userId: learner.id,
        product: input.product,
        amount: input.amount ?? priceOf(plan),
        days: plan.days,
        reference: newReference('OFF'),
        bankReference,
        gateway: PaymentGateway.OFFLINE,
        recordedById: admin.id,
        note: input.note?.trim() || null,
      },
    })
    .catch(async (error) => {
      // Two admins recording the same transfer at the same moment.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') throw await duplicate();
      throw error;
    });
  const result = await activatePurchase(purchase.id, {});
  if (result?.activated) {
    void announce(purchase.id);
    await rewardInviter(learner.id);
  }

  recordActivity({
    actor: { id: admin.id, role: admin.role, email: admin.email },
    action: 'PLAN_PAYMENT_RECORDED',
    entityType: 'PLAN_PURCHASE',
    entityId: purchase.id,
    category: AuditCategory.PAYMENTS,
    summary: `Recorded ${naira(purchase.amount)} for ${plan.name} from ${learner.name}, bank reference ${bankReference}`,
    metadata: { product: input.product, amount: purchase.amount, bankReference, learnerId: learner.id },
  });
  return result?.purchase ?? purchase;
}

/**
 * Marks a payment as refunded. The payment stays in the books and a matching
 * negative entry (a reversal) is added, so totals stay true and nothing is
 * erased; the learner's Pro time from that payment ends now. This records the
 * refund only: the money itself is sent back through the bank or Paystack.
 */
export async function refundPurchase(admin: BillingUser, purchaseId: string, input: { reason: string }) {
  const reason = input.reason.trim();
  const result = await prisma.$transaction(async (db) => {
    const purchase = await db.planPurchase.findUnique({
      where: { id: purchaseId },
      include: { user: { select: { id: true, name: true, role: true } } },
    });
    if (!purchase || purchase.status !== PlanPurchaseStatus.PAID) {
      throw new AppError(404, 'Payment not found');
    }
    await lockPlan(db, purchase.userId);
    const fresh = await db.planPurchase.findUnique({ where: { id: purchaseId } });
    if (fresh?.refundedAt) throw new AppError(409, 'This payment has already been refunded.');

    const now = new Date();
    await db.planPurchase.update({ where: { id: purchaseId }, data: { refundedAt: now, refundReason: reason } });
    const reversal = await db.planPurchase.create({
      data: {
        userId: purchase.userId,
        product: purchase.product,
        amount: -purchase.amount,
        reference: `REV-${purchase.reference}`,
        status: PlanPurchaseStatus.REVERSAL,
        gateway: purchase.gateway,
        reversalOfId: purchase.id,
        recordedById: admin.id,
        note: reason,
        paidAt: now,
      },
    });
    await bringBonusesForward(db, purchase.userId, now);
    return { purchase, reversal };
  });
  await takeBackReward(result.purchase.userId).catch((error) =>
    console.error('Could not take back the invite reward:', (error as Error).message),
  );

  recordActivity({
    actor: { id: admin.id, role: admin.role, email: admin.email },
    action: 'PLAN_PAYMENT_REFUNDED',
    entityType: 'PLAN_PURCHASE',
    entityId: purchaseId,
    category: AuditCategory.PAYMENTS,
    summary: `Refunded ${naira(result.purchase.amount)} to ${result.purchase.user.name} (reference ${result.purchase.reference}): ${reason}`,
    metadata: { reversalId: result.reversal.id, amount: result.purchase.amount, reason },
  });
  await createNotification({
    userId: result.purchase.user.id,
    role: result.purchase.user.role,
    title: 'Your payment was refunded',
    body: `We have refunded ${naira(result.purchase.amount)}. Your scores and history are kept, and you can keep practising on the free plan.`,
  }).catch((error) => console.error('Could not send the refund notification', error));

  return { refunded: true, reversalId: result.reversal.id };
}

export type PlanReportFilters = { take: number; product?: PlanProduct; department?: string };

// Renewals due: Pro that runs out within this many days with nothing paid after it.
const RENEWALS_DUE_DAYS = 7;
// Subscriptions list: current Pro, and plans that ended this recently.
const SUBSCRIPTIONS_ENDED_WITHIN_DAYS = 30;
const FAILED_WITHIN_DAYS = 30;

/**
 * The payments admin page: this month's figures, the payments list and the
 * subscriptions list, all narrowed by plan and department when asked.
 */
export async function listPlanPurchases(query: PlanReportFilters) {
  const now = new Date();
  const monthStart = lagosMonthStart();
  const learnerWhere: Prisma.UserWhereInput | undefined = query.department
    ? { learnerProfile: { is: { department: query.department } } }
    : undefined;
  const where: Prisma.PlanPurchaseWhereInput = {
    status: { in: [PlanPurchaseStatus.PAID, PlanPurchaseStatus.REVERSAL, PlanPurchaseStatus.FAILED] },
    ...(query.product ? { product: query.product } : {}),
    ...(learnerWhere ? { user: learnerWhere } : {}),
  };
  const money = { ...where, status: { in: [PlanPurchaseStatus.PAID, PlanPurchaseStatus.REVERSAL] } };

  const [rules, purchases, totals, monthRevenue, failed] = await Promise.all([
    getRules(),
    prisma.planPurchase.findMany({
      where,
      orderBy: [{ paidAt: { sort: 'desc', nulls: 'last' } }, { createdAt: 'desc' }],
      take: query.take,
      include: {
        user: {
          select: { name: true, email: true, learnerProfile: { select: { department: true, whatsapp: true } } },
        },
      },
    }),
    prisma.planPurchase.groupBy({ by: ['product', 'status'], where: money, _count: { _all: true }, _sum: { amount: true } }),
    // The same rule as the shared Pro revenue metric: test accounts left out.
    prisma.planPurchase.aggregate({
      where: { ...money, paidAt: { gte: monthStart }, user: { ...(learnerWhere ?? {}), isTest: false } },
      _sum: { amount: true },
    }),
    prisma.planPurchase.count({
      where: { ...where, status: PlanPurchaseStatus.FAILED, createdAt: { gte: new Date(now.getTime() - FAILED_WITHIN_DAYS * DAY_MS) } },
    }),
  ]);

  const recorders = await prisma.user.findMany({
    where: { id: { in: [...new Set(purchases.flatMap((purchase) => (purchase.recordedById ? [purchase.recordedById] : [])))] } },
    select: { id: true, name: true },
  });
  const recorderName = new Map(recorders.map((user) => [user.id, user.name]));

  // Per plan: payments counted, money net of refunds.
  const byProduct = new Map<PlanProduct, { count: number; amount: number }>();
  for (const total of totals) {
    const row = byProduct.get(total.product) ?? { count: 0, amount: 0 };
    row.count += total.status === PlanPurchaseStatus.PAID ? total._count._all : -total._count._all;
    row.amount += total._sum.amount ?? 0;
    byProduct.set(total.product, row);
  }

  const subscriptions = await listSubscriptions(query, learnerWhere, rules.graceDays, now);
  const renewalsDueBy = now.getTime() + RENEWALS_DUE_DAYS * DAY_MS;

  return {
    figures: {
      revenueThisMonth: monthRevenue._sum.amount ?? 0,
      activePro: subscriptions.filter((row) => row.status === 'ACTIVE' || row.status === 'GRACE').length,
      renewalsDue: subscriptions.filter(
        (row) => (row.status === 'ACTIVE' || row.status === 'GRACE') && row.proUntil && row.proUntil.getTime() <= renewalsDueBy,
      ).length,
      failed,
      renewalsDueDays: RENEWALS_DUE_DAYS,
      failedWithinDays: FAILED_WITHIN_DAYS,
    },
    purchases: purchases.map((purchase) => ({
      id: purchase.id,
      learner: {
        name: purchase.user.name,
        email: purchase.user.email,
        department: purchase.user.learnerProfile?.department ?? null,
        whatsapp: purchase.user.learnerProfile?.whatsapp ?? null,
      },
      product: purchase.product,
      amount: purchase.amount,
      status: purchase.status,
      gateway: purchase.gateway,
      channel: purchase.channel,
      reference: purchase.reference,
      bankReference: purchase.bankReference,
      note: purchase.note,
      recordedBy: purchase.recordedById ? recorderName.get(purchase.recordedById) ?? null : null,
      refundedAt: purchase.refundedAt,
      refundReason: purchase.refundReason,
      paidAt: purchase.paidAt,
      createdAt: purchase.createdAt,
      startsAt: purchase.startsAt,
      endsAt: purchase.endsAt,
    })),
    subscriptions,
    totals: [...byProduct].map(([product, total]) => ({ product, ...total })),
    activeProLearners: subscriptions.filter((row) => row.status === 'ACTIVE' || row.status === 'GRACE').length,
    leads: await listCheckoutLeads(now, query.department),
  };
}

/** One row per learner who has Pro now or whose Pro ended in the last 30 days. */
async function listSubscriptions(
  query: PlanReportFilters,
  learnerWhere: Prisma.UserWhereInput | undefined,
  graceDays: number,
  now: Date,
) {
  const users = await prisma.user.findMany({
    where: {
      ...learnerWhere,
      planPurchases: {
        some: {
          status: PlanPurchaseStatus.PAID,
          endsAt: { gte: new Date(now.getTime() - SUBSCRIPTIONS_ENDED_WITHIN_DAYS * DAY_MS) },
        },
      },
    },
    take: 500,
    select: {
      id: true,
      name: true,
      email: true,
      learnerProfile: { select: { department: true, whatsapp: true } },
      planPurchases: {
        where: { status: PlanPurchaseStatus.PAID },
        select: { product: true, startsAt: true, endsAt: true, paidAt: true, refundedAt: true },
      },
      proBonuses: { where: { cancelledAt: null }, select: { startsAt: true, endsAt: true, cancelledAt: true } },
    },
  });

  return users
    .map((user) => {
      const sub = subscriptionOf(user.planPurchases, graceDays, now, user.proBonuses);
      const paid = user.planPurchases.filter((purchase) => !purchase.refundedAt && purchase.endsAt);
      const last = paid.sort((a, b) => b.endsAt!.getTime() - a.endsAt!.getTime())[0];
      return {
        userId: user.id,
        name: user.name,
        email: user.email,
        department: user.learnerProfile?.department ?? null,
        whatsapp: user.learnerProfile?.whatsapp ?? null,
        status: sub.status,
        product: sub.product ?? last?.product ?? null,
        // When Pro ends (or ended), including time already paid for after it.
        proUntil: sub.proUntil ?? last?.endsAt ?? null,
        graceUntil: sub.graceUntil,
        payments: paid.length,
      };
    })
    .filter((row) => !query.product || row.product === query.product)
    .sort((a, b) => (a.proUntil?.getTime() ?? 0) - (b.proUntil?.getTime() ?? 0));
}

/**
 * Learners who filled in their details to pay in the last 30 days but are not
 * on Pro: the people to follow up with on WhatsApp.
 */
async function listCheckoutLeads(now: Date, department?: string) {
  const profiles = await prisma.learnerProfile.findMany({
    where: {
      checkoutDetailsAt: { gte: new Date(now.getTime() - 30 * DAY_MS) },
      ...(department ? { department } : {}),
      user: {
        planPurchases: {
          none: { status: PlanPurchaseStatus.PAID, refundedAt: null, endsAt: { gt: now } },
        },
      },
    },
    orderBy: { checkoutDetailsAt: 'desc' },
    take: 50,
    select: {
      department: true,
      whatsapp: true,
      parentWhatsapp: true,
      state: true,
      checkoutPlan: true,
      checkoutDetailsAt: true,
      user: { select: { id: true, name: true, email: true } },
    },
  });
  return profiles.map(({ user, ...details }) => ({ id: user.id, name: user.name, email: user.email, ...details }));
}
