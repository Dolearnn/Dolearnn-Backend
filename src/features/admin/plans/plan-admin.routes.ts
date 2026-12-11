import { Router } from 'express';
import { PlanProduct } from '@prisma/client';
import { z } from 'zod';
import { asyncHandler } from '../../../lib/http';
import { DEPARTMENTS } from '../../billing/checkout-details';
import { listPlanPurchases, recordOfflinePurchase, refundPurchase } from '../../billing/billing.service';

export const planAdminRoutes = Router();

planAdminRoutes.get(
  '/purchases',
  asyncHandler(async (req, res) => {
    const filters = z
      .object({
        take: z.coerce.number().int().min(1).max(200).default(50),
        product: z.nativeEnum(PlanProduct).optional(),
        department: z.enum(DEPARTMENTS).optional(),
      })
      .parse(req.query);
    res.json(await listPlanPurchases(filters));
  }),
);

// A bank transfer or lesson-centre sale the team has confirmed.
planAdminRoutes.post(
  '/purchases',
  asyncHandler(async (req, res) => {
    const input = z
      .object({
        email: z.string().trim().email(),
        product: z.nativeEnum(PlanProduct),
        // The bank's own reference for the transfer; the same one is refused twice.
        bankReference: z.string().trim().min(4, 'Enter the bank reference for this payment').max(60),
        amount: z.coerce.number().int().min(0).max(1_000_000).optional(),
        note: z.string().trim().max(300).optional(),
      })
      .parse(req.body);
    res.status(201).json(await recordOfflinePurchase(req.user!, input));
  }),
);

// Marks a payment as refunded and adds the reversal entry. Records only: the
// money is sent back through the bank or Paystack.
planAdminRoutes.post(
  '/purchases/:purchaseId/refund',
  asyncHandler(async (req, res) => {
    const { purchaseId } = z.object({ purchaseId: z.string().trim().min(1).max(64) }).parse(req.params);
    const input = z.object({ reason: z.string().trim().min(3, 'Say why this payment is being refunded').max(300) }).parse(req.body);
    res.json(await refundPurchase(req.user!, purchaseId, input));
  }),
);
