import { Role } from '@prisma/client';
import { z } from 'zod';

const flag = z
  .enum(['true', 'false', '1', '0'])
  .transform((value) => value === 'true' || value === '1')
  .optional();

export const listAuditLogsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
  search: z.string().trim().max(200).optional(),
  category: z.string().trim().max(40).optional(),
  action: z.string().trim().max(80).optional(),
  entityType: z.string().trim().max(80).optional(),
  actorRole: z.nativeEnum(Role).optional(),
  actorUserId: z.string().trim().max(64).optional(),
  outcome: z.enum(['SUCCESS', 'FAILED']).optional(),
  /** Instead of dates: everything in the hours up to now. */
  lastHours: z.coerce.number().int().min(1).max(24 * 90).optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  hidePageViews: flag,
});

const days = z.coerce.number().int().min(1).max(30);

export const listActivityStudentsSchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
  search: z.string().trim().max(100).optional(),
  department: z.enum(['SCIENCE', 'ARTS', 'COMMERCIAL']).optional(),
  stage: z.enum(['SIGNED_UP', 'ACTIVATED', 'CAME_BACK', 'PRO']).optional(),
  /** Only learners with an open flag on Students to watch. */
  flagged: flag,
  /** Seen in this many Lagos days, today being the first. */
  seenDays: days.optional(),
});

export type ListActivityStudentsInput = z.infer<typeof listActivityStudentsSchema>;

export const problemsQuerySchema = z.object({ days: days.default(1) });

export const activityStudentSchema = z.object({ userId: z.string().trim().min(1).max(64) });

export type ListAuditLogsQueryInput = z.infer<typeof listAuditLogsQuerySchema>;
