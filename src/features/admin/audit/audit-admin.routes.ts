import { Router } from 'express';
import { asyncHandler } from '../../../lib/http';
import { isSuperAdmin } from '../../../lib/super-admin';
import { findProblems, getActivitySummary, getStudentStory, listActivityStudents } from './activity-view.service';
import { activityStudentSchema, listActivityStudentsSchema, listAuditLogsQuerySchema, problemsQuerySchema } from './audit-admin.schemas';
import { listAuditLogs } from './audit-admin.service';

export const auditAdminRoutes = Router();

auditAdminRoutes.get(
  '/',
  asyncHandler(async (req, res) => {
    const input = listAuditLogsQuerySchema.parse(req.query);
    const result = await listAuditLogs(input, isSuperAdmin(req.user));
    res.json(result);
  }),
);

auditAdminRoutes.get(
  '/summary',
  asyncHandler(async (_req, res) => {
    res.json({ summary: await getActivitySummary() });
  }),
);

auditAdminRoutes.get(
  '/students',
  asyncHandler(async (req, res) => {
    res.json(await listActivityStudents(listActivityStudentsSchema.parse(req.query)));
  }),
);

auditAdminRoutes.get(
  '/students/:userId',
  asyncHandler(async (req, res) => {
    const { userId } = activityStudentSchema.parse(req.params);
    res.json(await getStudentStory(userId, isSuperAdmin(req.user)));
  }),
);

auditAdminRoutes.get(
  '/problems',
  asyncHandler(async (req, res) => {
    res.json(await findProblems(problemsQuerySchema.parse(req.query).days));
  }),
);
