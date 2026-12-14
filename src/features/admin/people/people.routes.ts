import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../../lib/http';
import { getPersonRecord, listPeople, listPeopleSchema } from './people.service';

/** Admin only (mounted under /api/admin/people): the Students page. */
export const peopleAdminRoutes = Router();

peopleAdminRoutes.get(
  '/',
  asyncHandler(async (req, res) => {
    res.json(await listPeople(listPeopleSchema.parse(req.query)));
  }),
);

peopleAdminRoutes.get(
  '/:userId',
  asyncHandler(async (req, res) => {
    res.json(await getPersonRecord(z.object({ userId: z.string().trim().min(1).max(64) }).parse(req.params).userId));
  }),
);
