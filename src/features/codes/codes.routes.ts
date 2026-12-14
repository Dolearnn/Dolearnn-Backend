import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../lib/http';
import { cancelUnused, createBatch, getBatch, listBatches, MAX_CODES } from './codes.service';

export const codeAdminRoutes = Router();

const batchIdSchema = z.string().trim().min(1).max(64);

codeAdminRoutes.get(
  '/',
  asyncHandler(async (_req, res) => {
    res.json(await listBatches());
  }),
);

codeAdminRoutes.post(
  '/',
  asyncHandler(async (req, res) => {
    const input = z
      .object({
        buyer: z.string().trim().min(3, 'Enter the school or lesson centre').max(120),
        count: z.number().int().min(1, 'Make at least 1 code').max(MAX_CODES, `Make at most ${MAX_CODES} codes at a time`),
        days: z.number().int().min(1, 'Enter the days of Pro').max(365, 'A code can give at most 365 days'),
        amount: z.number().int().min(0).max(50_000_000),
        bankReference: z.string().trim().min(4, 'Enter the bank reference for this payment').max(60).optional(),
        note: z.string().trim().max(300).optional(),
        expiresAt: z.coerce.date(),
      })
      .parse(req.body);
    res.status(201).json(await createBatch(req.user!, input));
  }),
);

codeAdminRoutes.get(
  '/:id',
  asyncHandler(async (req, res) => {
    res.json(await getBatch(batchIdSchema.parse(req.params.id)));
  }),
);

codeAdminRoutes.post(
  '/:id/cancel-unused',
  asyncHandler(async (req, res) => {
    res.json(await cancelUnused(req.user!, batchIdSchema.parse(req.params.id)));
  }),
);
