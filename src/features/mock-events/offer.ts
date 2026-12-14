import { PlanProduct } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { verifiedPayment } from '../ambassadors/rewards';

/*
 * A live event's price for the first month of Pro. It is for those who finished
 * that event's mini-mock and have never paid, and it stops at the time set: the
 * checkout asks here for the price, so it cannot be had a minute later.
 */
export const OFFER_PRODUCT = PlanProduct.PRO_MONTH;

export type EventOffer = { eventId: string; event: string; product: PlanProduct; price: number; endsAt: Date };

/** The best event price this learner can use now, if any. */
export async function eventOffer(userId: string, now = new Date()): Promise<EventOffer | null> {
  const entry = await prisma.mockEntry.findFirst({
    where: {
      userId,
      submittedAt: { not: null },
      event: { offerPrice: { not: null }, offerEndsAt: { gt: now } },
      user: { planPurchases: { none: verifiedPayment } },
    },
    orderBy: { event: { offerPrice: 'asc' } },
    select: { event: { select: { id: true, name: true, offerPrice: true, offerEndsAt: true } } },
  });
  if (!entry) return null;
  const { event } = entry;
  return { eventId: event.id, event: event.name, product: OFFER_PRODUCT, price: event.offerPrice!, endsAt: event.offerEndsAt! };
}

/** A plan as it is shown to this learner: the event price, with the usual one crossed out. */
export function withOffer<T extends { product: PlanProduct; price: number; foundingEndsAt: string | null }>(plan: T, offer: EventOffer | null): T {
  if (!offer || offer.product !== plan.product || offer.price >= plan.price) return plan;
  return { ...plan, price: offer.price, foundingEndsAt: offer.endsAt.toISOString() };
}
