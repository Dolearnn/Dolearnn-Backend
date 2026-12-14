import { Router } from 'express';
import { PlanProduct } from '@prisma/client';
import { z } from 'zod';
import { asyncHandler } from '../../lib/http';
import { requireAuth } from '../../middleware/auth';
import { rateLimit } from '../../middleware/rate-limit';
import { confirmCheckout, getMyBilling, handlePaystackEvent, startCheckout } from './billing.service';
import { redeemCode } from '../codes/codes.service';
import { checkoutDetailsSchema, getCheckoutDetails, saveCheckoutDetails } from './checkout-details';
import { isPaystackSignature } from './paystack';
import { listProducts } from './plans';
import { markWhyProClicked, markWhyProShown, WHY_PRO_CLICKS, WHY_PRO_MOMENTS } from './why-pro';

export const billingRoutes = Router();

const byUser = (req: { user?: { id: string } }) => req.user?.id ?? 'anonymous';

// Public: plan names and today's prices.
billingRoutes.get(
  '/plans',
  asyncHandler(async (_req, res) => {
    res.set('Cache-Control', 'public, max-age=300');
    res.json({ products: await listProducts() });
  }),
);

// Paystack calls this after a payment. Only signed calls are acted on, and the
// payment is still checked with Paystack before Pro is switched on.
billingRoutes.post(
  '/paystack/webhook',
  asyncHandler(async (req, res) => {
    if (!req.rawBody || !isPaystackSignature(req.rawBody, req.header('x-paystack-signature'))) {
      res.sendStatus(401);
      return;
    }
    await handlePaystackEvent(req.body);
    res.sendStatus(200);
  }),
);

billingRoutes.use(requireAuth);

billingRoutes.get(
  '/me',
  asyncHandler(async (req, res) => {
    res.json(await getMyBilling(req.user!));
  }),
);

// The "Why Pro" screen was shown, or a button on it was pressed.
billingRoutes.post(
  '/why-pro',
  rateLimit({
    keyPrefix: 'billing-why-pro',
    windowMs: 60 * 1000,
    max: 20,
    message: 'Too many requests. Please wait a minute.',
    keyGenerator: byUser,
  }),
  asyncHandler(async (req, res) => {
    const { moment, clicked } = z.object({ moment: z.enum(WHY_PRO_MOMENTS), clicked: z.enum(WHY_PRO_CLICKS).optional() }).parse(req.body);
    if (clicked) await markWhyProClicked(req.user!, moment, clicked);
    else await markWhyProShown(req.user!, moment);
    res.status(204).send();
  }),
);

billingRoutes.post(
  '/checkout',
  rateLimit({
    keyPrefix: 'billing-checkout',
    windowMs: 10 * 60 * 1000,
    max: 10,
    message: 'Too many payment attempts. Please wait a few minutes.',
    keyGenerator: byUser,
  }),
  asyncHandler(async (req, res) => {
    const { product } = z.object({ product: z.nativeEnum(PlanProduct) }).parse(req.body);
    res.status(201).json(await startCheckout(req.user!, product));
  }),
);

billingRoutes.post(
  '/confirm',
  rateLimit({
    keyPrefix: 'billing-confirm',
    windowMs: 10 * 60 * 1000,
    max: 30,
    message: 'Too many checks. Please wait a few minutes.',
    keyGenerator: byUser,
  }),
  asyncHandler(async (req, res) => {
    const { reference } = z.object({ reference: z.string().trim().min(6).max(100) }).parse(req.body);
    res.json(await confirmCheckout(req.user!, reference));
  }),
);

// A Pro code from a school or a lesson centre. Only wrong codes count towards
// the limit: it is there to stop guessing.
billingRoutes.post(
  '/redeem',
  rateLimit({
    keyPrefix: 'billing-redeem',
    windowMs: 60 * 60 * 1000,
    max: 10,
    message: (wait) => `Too many wrong codes. Try again in ${wait}.`,
    keyGenerator: byUser,
    failuresOnly: true,
  }),
  asyncHandler(async (req, res) => {
    const { code } = z.object({ code: z.string().trim().min(4, 'Enter your code').max(40) }).parse(req.body);
    res.json(await redeemCode(req.user!, code));
  }),
);

// The details a learner gives before paying. Saved here, before Paystack
// opens, so they are kept even if the payment is abandoned.
billingRoutes.get(
  '/details',
  asyncHandler(async (req, res) => {
    res.json(await getCheckoutDetails(req.user!.id));
  }),
);

billingRoutes.put(
  '/details',
  rateLimit({
    keyPrefix: 'billing-details',
    windowMs: 10 * 60 * 1000,
    max: 30,
    message: 'Too many attempts. Please wait a few minutes and try again.',
    keyGenerator: (req) => req.user?.id ?? 'anon',
  }),
  asyncHandler(async (req, res) => {
    const input = checkoutDetailsSchema.parse(req.body);
    res.json(await saveCheckoutDetails(req.user!.id, input));
  }),
);
