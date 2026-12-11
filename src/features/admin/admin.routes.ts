import { Router } from 'express';
import { Role } from '@prisma/client';
import { accountAdminRoutes } from './accounts/account-admin.routes';
import { auditAdminRoutes } from './audit/audit-admin.routes';
import { classAdminRoutes } from '../classes/classes.routes';
import { leadAdminRoutes } from './leads/lead-admin.routes';
import { requireAuth, requireRole } from '../../middleware/auth';
import { paymentAdminRoutes } from './payments/payment-admin.routes';
import { planAdminRoutes } from './plans/plan-admin.routes';
import { quizAdminRoutes } from './quiz/quiz-admin.routes';
import { reportAdminRoutes } from './reports/report-admin.routes';
import { sessionAdminRoutes } from './sessions/session-admin.routes';
import { studentAdminRoutes } from './students/student-admin.routes';
import { teacherAdminRoutes } from './teachers/teacher-admin.routes';

export const adminRoutes = Router();

adminRoutes.use(requireAuth, requireRole(Role.ADMIN));
adminRoutes.use('/accounts', accountAdminRoutes);
adminRoutes.use('/audit', auditAdminRoutes);
adminRoutes.use('/classes', classAdminRoutes);
adminRoutes.use('/leads', leadAdminRoutes);
adminRoutes.use('/payments', paymentAdminRoutes);
adminRoutes.use('/plans', planAdminRoutes);
adminRoutes.use('/quiz', quizAdminRoutes);
adminRoutes.use('/reports', reportAdminRoutes);
adminRoutes.use('/sessions', sessionAdminRoutes);
adminRoutes.use('/students', studentAdminRoutes);
adminRoutes.use('/teachers', teacherAdminRoutes);
