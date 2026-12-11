import { PlanProduct } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { createTtlCache } from '../../lib/ttl-cache';

/*
 * What learners can buy, and what the free plan includes. Both live in the
 * database (the Plan and BillingSettings tables), so a price or a limit can be
 * changed without a code change. The values below are only what the app falls
 * back to if those tables cannot be read. Prices are naira.
 */

export type PlanRow = {
  product: PlanProduct;
  name: string;
  price: number;
  days: number;
  active: boolean;
  sortOrder: number;
  foundingPrice: number | null;
  foundingEndsAt: Date | null;
};

export type BillingRules = {
  quizzesPerDay: number;
  utmePapersPerMonth: number;
  graceDays: number;
  cycleStartsAt: Date | null;
};

const DEFAULT_PLANS: PlanRow[] = [
  { product: PlanProduct.PRO_MONTH, name: 'Pro, 30 days', price: 7_000, days: 30, active: true, sortOrder: 1, foundingPrice: null, foundingEndsAt: null },
  { product: PlanProduct.PRO_3M, name: 'Pro, 90 days', price: 20_000, days: 90, active: true, sortOrder: 2, foundingPrice: null, foundingEndsAt: null },
  // No longer sold; learners who bought one keep it to its end date.
  { product: PlanProduct.EXAM_PASS, name: 'Exam Season Pass', price: 12_000, days: 90, active: false, sortOrder: 3, foundingPrice: 8_000, foundingEndsAt: new Date('2027-01-01T00:00:00+01:00') },
];

export const DEFAULT_RULES: BillingRules = {
  // Quizzes a free learner can use each Lagos day. The Daily and Arena battles
  // are always free and do not count.
  quizzesPerDay: 5,
  // Full UTME papers a free learner can use each Lagos calendar month.
  utmePapersPerMonth: 1,
  // Days of Pro after a plan runs out, while the learner is reminded to renew.
  graceDays: 3,
  cycleStartsAt: null,
};

const CACHE_MS = 60 * 1000;
const cache = createTtlCache<{ plans: PlanRow[]; rules: BillingRules }>(CACHE_MS, 1);

const isProduct = (value: string): value is PlanProduct =>
  (Object.values(PlanProduct) as string[]).includes(value);

async function load() {
  try {
    const [plans, settings] = await Promise.all([
      prisma.plan.findMany({ orderBy: [{ sortOrder: 'asc' }, { product: 'asc' }] }),
      prisma.billingSettings.findUnique({ where: { id: 'default' } }),
    ]);
    const rows = plans.flatMap((plan) => (isProduct(plan.product) ? [{ ...plan, product: plan.product }] : []));
    return {
      plans: rows.length > 0 ? rows : DEFAULT_PLANS,
      rules: settings
        ? {
            quizzesPerDay: settings.quizzesPerDay,
            utmePapersPerMonth: settings.utmePapersPerMonth,
            graceDays: settings.graceDays,
            cycleStartsAt: settings.cycleStartsAt,
          }
        : DEFAULT_RULES,
    };
  } catch (error) {
    console.error('Could not read plans from the database; using the built-in ones.', (error as Error).message);
    return { plans: DEFAULT_PLANS, rules: DEFAULT_RULES };
  }
}

const config = () => cache.get('billing', load);

/** Call after an admin changes a plan or the rules. */
export function invalidatePlans() {
  cache.clear();
}

export async function getRules() {
  return (await config()).rules;
}

/** Every plan, including ones no longer sold (needed to describe old payments). */
export async function getPlans() {
  return (await config()).plans;
}

export async function getPlanRow(product: PlanProduct) {
  const plan = (await getPlans()).find((row) => row.product === product);
  // A product the table has no row for still has its built-in definition.
  return plan ?? DEFAULT_PLANS.find((row) => row.product === product)!;
}

export function priceOf(plan: PlanRow, at = new Date()) {
  return plan.foundingPrice !== null && plan.foundingEndsAt !== null && at < plan.foundingEndsAt
    ? plan.foundingPrice
    : plan.price;
}

function offer(plan: PlanRow, at: Date) {
  const current = priceOf(plan, at);
  return {
    product: plan.product,
    name: plan.name,
    days: plan.days,
    // Kept for app versions that still read months.
    months: Math.max(1, Math.round(plan.days / 30)),
    price: current,
    // The usual price, shown crossed out while a founding price applies.
    fullPrice: plan.price,
    foundingEndsAt: current < plan.price ? plan.foundingEndsAt!.toISOString() : null,
  };
}

/** The plans on sale, as the pricing page shows them. */
export async function listProducts(at = new Date()) {
  return (await getPlans()).filter((plan) => plan.active).map((plan) => offer(plan, at));
}

const DAY_MS = 24 * 60 * 60 * 1000;

export function addDays(from: Date, days: number) {
  return new Date(from.getTime() + days * DAY_MS);
}
