import { Router, type Request } from 'express';
import { z } from 'zod';
import { AppError, asyncHandler } from '../../lib/http';
import { optionalAuth, requireAuth } from '../../middleware/auth';
import { rateLimit } from '../../middleware/rate-limit';
import { auditAdmissions, getCapabilities, requirePermission } from './access';
import { analystUsage, ask, askSchema, deleteConversation, getConversation, listConversations } from './analyst.service';
import {
  calculateAggregate,
  checkEligibility,
  deleteEligibilityReport,
  generateRecommendations,
  getEligibilityReport,
  getLatestRecommendations,
  getRecommendationReport,
  listEligibilityReports,
  listRecommendationReports,
  myBestGrades,
} from './assessment.service';
import {
  addSlots,
  adminCancelBooking,
  applyAsConsultant,
  bookingSchema,
  cancelMyBooking,
  completeBooking,
  confirmBookingPayment,
  consultantCancel,
  consultantProfileSchema,
  createBooking,
  getConsultant,
  getMyBooking,
  getMyConsultant,
  listCategories,
  listConsultantBookings,
  listConsultants,
  listMyBookings,
  listMySlots,
  markNoShow,
  markRefunded,
  meetingSchema,
  refundPayment,
  removeSlot,
  rescheduleMyBooking,
  reviewMyBooking,
  reviewSchema,
  saveFollowUp,
  setMeetingUrl,
  slotsSchema,
  startBookingPayment,
} from './consult.service';
import {
  compareInstitutions,
  getCourse,
  getCutoffHistory,
  getInstitution,
  getMeta,
  getOffering,
  listAnnouncements,
  listCourses,
  listInstitutions,
  listOfferingsForPicker,
  quickSearch,
} from './directory.service';
import * as data from './manage-data.service';
import * as ops from './manage-ops.service';
import {
  addPostUtme,
  addSitting,
  deleteMyData,
  deletePostUtme,
  deleteSitting,
  deleteUtme,
  exportMyData,
  getDashboard,
  getMyProfile,
  getSaved,
  listMyNotifications,
  postUtmeSchema,
  profileSchema,
  saveCourse,
  saveInstitution,
  saveProfile,
  saveUtme,
  shortlistOffering,
  sittingSchema,
  unsaveCourse,
  unsaveInstitution,
  unshortlistOffering,
  updateSitting,
  utmeSchema,
} from './profile.service';
import { getSettings, settingsSchema, updateSettings } from './settings';
import { institutionTypeEnum, ownershipEnum } from './schemas';
import { deleteWaitlistEntry, exportWaitlist, getLaunchState, joinWaitlist, listWaitlist, waitlistSchema } from './waitlist.service';
import { getSessions, getSubjects } from './shared';

/*
 * /api/admissions
 *   public directory, cut-offs, calculator and consultants
 *   /me          the learner's own profile, reports, analyst and bookings
 *   /consultant  the consultant workspace
 *   /manage      the admissions console (staff roles and permissions)
 */

export const admissionsRoutes = Router();

const userKey = (req: Request) => req.user?.id ?? req.ip ?? 'anonymous';
const id = (req: Request, name = 'id'): string => {
  const value: unknown = req.params[name];
  if (typeof value !== 'string' || !value || value.length > 120) throw new AppError(400, 'Invalid id');
  return value;
};
const actor = (req: Request) => req.user!;

const page = z.object({
  page: z.coerce.number().int().min(1).max(1000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});
const text = (max = 120) => z.string().trim().max(max).optional().transform((value) => (value ? value : undefined));

// ---------------------------------------------------------------------------
// Public
// ---------------------------------------------------------------------------

const publicRoutes = Router();
publicRoutes.use(optionalAuth);
publicRoutes.use(
  rateLimit({ keyPrefix: 'adm-public', windowMs: 60 * 1000, max: 240, message: 'Too many requests. Please slow down a little.' }),
);

publicRoutes.get(
  '/meta',
  asyncHandler(async (_req, res) => {
    res.set('Cache-Control', 'public, max-age=120');
    res.json(await getMeta());
  }),
);

// What learners can open at the current launch stage (read by the site's gate).
publicRoutes.get(
  '/launch',
  asyncHandler(async (_req, res) => {
    res.set('Cache-Control', 'public, max-age=60');
    res.json(await getLaunchState());
  }),
);

// "Tell me when it opens" on the coming-soon page.
publicRoutes.post(
  '/waitlist',
  rateLimit({ keyPrefix: 'adm-waitlist', windowMs: 60 * 60 * 1000, max: 8, message: 'Too many sign-ups from this connection. Please try again later.' }),
  asyncHandler(async (req, res) => {
    const parsed = waitlistSchema.safeParse(req.body);
    if (!parsed.success) throw new AppError(400, parsed.error.issues[0]?.message ?? 'Please check the form and try again.');
    res.status(201).json(await joinWaitlist(parsed.data, req.user?.id ?? null));
  }),
);

publicRoutes.get(
  '/search',
  asyncHandler(async (req, res) => {
    const { q } = z.object({ q: z.string().trim().max(80).default('') }).parse(req.query);
    res.json(await quickSearch(q));
  }),
);

publicRoutes.get(
  '/institutions',
  asyncHandler(async (req, res) => {
    const query = page
      .extend({
        q: text(),
        type: institutionTypeEnum.optional(),
        ownership: ownershipEnum.optional(),
        state: text(40),
        course: text(),
        faculty: text(),
        sort: z.enum(['name', 'state', 'courses']).optional(),
      })
      .parse(req.query);
    res.json(await listInstitutions(query, req.user?.id));
  }),
);

publicRoutes.get(
  '/institutions/compare',
  asyncHandler(async (req, res) => {
    const { slugs } = z.object({ slugs: z.string().max(600) }).parse(req.query);
    res.json(await compareInstitutions(slugs.split(',').map((slug) => slug.trim()).filter(Boolean)));
  }),
);

publicRoutes.get(
  '/institutions/:slug',
  asyncHandler(async (req, res) => {
    res.json(await getInstitution(id(req, 'slug'), req.user?.id));
  }),
);

publicRoutes.get(
  '/institutions/:slug/offerings',
  asyncHandler(async (req, res) => {
    res.json(await listOfferingsForPicker(id(req, 'slug')));
  }),
);

publicRoutes.get(
  '/courses',
  asyncHandler(async (req, res) => {
    const query = page.extend({ q: text(), field: text(80), institution: text() }).parse(req.query);
    res.json(await listCourses(query, req.user?.id));
  }),
);

publicRoutes.get(
  '/courses/:slug',
  asyncHandler(async (req, res) => {
    res.json(await getCourse(id(req, 'slug'), req.user?.id));
  }),
);

publicRoutes.get(
  '/offerings/:id',
  asyncHandler(async (req, res) => {
    res.json(await getOffering(id(req), req.user?.id));
  }),
);

publicRoutes.get(
  '/cutoffs',
  asyncHandler(async (req, res) => {
    const query = z.object({ institution: z.string().trim().min(1).max(120), course: text() }).parse(req.query);
    res.json(await getCutoffHistory(query));
  }),
);

publicRoutes.get(
  '/announcements',
  asyncHandler(async (req, res) => {
    res.json(await listAnnouncements(page.extend({ institution: text() }).parse(req.query)));
  }),
);

publicRoutes.post(
  '/aggregate/calculate',
  rateLimit({ keyPrefix: 'adm-aggregate', windowMs: 60 * 1000, max: 60, message: 'Too many calculations. Please wait a moment.', keyGenerator: userKey }),
  asyncHandler(async (req, res) => {
    const input = z
      .object({
        formulaId: z.string().min(1).max(40),
        useMine: z.boolean().default(false),
        utmeTotal: z.number().min(0).max(400).nullable().optional(),
        postUtme: z.object({ score: z.number().min(0).max(1000), maxScore: z.number().min(1).max(1000) }).nullable().optional(),
        olevelGrades: z.record(z.string().max(6), z.string().max(3)).nullable().optional(),
      })
      .parse(req.body);
    let { utmeTotal, olevelGrades } = input;
    if (input.useMine) {
      if (!req.user) throw new AppError(401, 'Sign in to use your saved results.');
      const mine = await myBestGrades(req.user.id);
      utmeTotal ??= mine.utmeTotal;
      olevelGrades ??= mine.olevelGrades;
    }
    res.json(await calculateAggregate({ formulaId: input.formulaId, utmeTotal, postUtme: input.postUtme, olevelGrades }));
  }),
);

publicRoutes.get(
  '/consult/categories',
  asyncHandler(async (_req, res) => {
    res.json(await listCategories());
  }),
);

publicRoutes.get(
  '/consultants',
  asyncHandler(async (req, res) => {
    const query = page.extend({ category: text(60), q: text(80), maxPrice: z.coerce.number().int().min(0).optional() }).parse(req.query);
    res.json(await listConsultants(query));
  }),
);

publicRoutes.get(
  '/consultants/:id',
  asyncHandler(async (req, res) => {
    res.json(await getConsultant(id(req)));
  }),
);

// ---------------------------------------------------------------------------
// The learner's own area
// ---------------------------------------------------------------------------

const me = Router();
me.use(requireAuth);

me.get('/capabilities', asyncHandler(async (req, res) => res.json(await getCapabilities(actor(req)))));
me.get('/dashboard', asyncHandler(async (req, res) => res.json(await getDashboard(actor(req).id))));
me.get('/notifications', asyncHandler(async (req, res) => res.json(await listMyNotifications(actor(req).id))));

me.get('/profile', asyncHandler(async (req, res) => res.json(await getMyProfile(actor(req).id))));
me.put('/profile', asyncHandler(async (req, res) => res.json(await saveProfile(actor(req).id, profileSchema.parse(req.body)))));
me.put('/profile/utme', asyncHandler(async (req, res) => res.json(await saveUtme(actor(req).id, utmeSchema.parse(req.body)))));
me.delete('/profile/utme/:id', asyncHandler(async (req, res) => res.json(await deleteUtme(actor(req).id, id(req)))));
me.post('/profile/sittings', asyncHandler(async (req, res) => res.status(201).json(await addSitting(actor(req).id, sittingSchema.parse(req.body)))));
me.put('/profile/sittings/:id', asyncHandler(async (req, res) => res.json(await updateSitting(actor(req).id, id(req), sittingSchema.parse(req.body)))));
me.delete('/profile/sittings/:id', asyncHandler(async (req, res) => res.json(await deleteSitting(actor(req).id, id(req)))));
me.post('/profile/post-utme', asyncHandler(async (req, res) => res.status(201).json(await addPostUtme(actor(req).id, postUtmeSchema.parse(req.body)))));
me.delete('/profile/post-utme/:id', asyncHandler(async (req, res) => res.json(await deletePostUtme(actor(req).id, id(req)))));
me.get('/my-results', asyncHandler(async (req, res) => res.json(await myBestGrades(actor(req).id))));

me.get('/data-export', asyncHandler(async (req, res) => {
  res.set('Content-Disposition', 'attachment; filename="dolearnn-admissions-data.json"');
  res.json(await exportMyData(actor(req).id));
}));
me.delete('/data', asyncHandler(async (req, res) => {
  z.object({ confirm: z.literal('DELETE') }).parse(req.body);
  res.json(await deleteMyData(actor(req).id));
}));

me.get('/saved', asyncHandler(async (req, res) => res.json(await getSaved(actor(req).id))));
me.put('/saved/institutions/:id', asyncHandler(async (req, res) => {
  const { notify } = z.object({ notify: z.boolean().default(true) }).parse(req.body ?? {});
  res.json(await saveInstitution(actor(req).id, id(req), notify));
}));
me.delete('/saved/institutions/:id', asyncHandler(async (req, res) => res.json(await unsaveInstitution(actor(req).id, id(req)))));
me.put('/saved/courses/:id', asyncHandler(async (req, res) => res.json(await saveCourse(actor(req).id, id(req)))));
me.delete('/saved/courses/:id', asyncHandler(async (req, res) => res.json(await unsaveCourse(actor(req).id, id(req)))));
me.put('/shortlist/:id', asyncHandler(async (req, res) => {
  const input = z.object({ rank: z.number().int().min(1).max(30).nullable().optional(), note: z.string().trim().max(300).nullable().optional() }).parse(req.body ?? {});
  res.json(await shortlistOffering(actor(req).id, id(req), input));
}));
me.delete('/shortlist/:id', asyncHandler(async (req, res) => res.json(await unshortlistOffering(actor(req).id, id(req)))));

me.post(
  '/eligibility',
  rateLimit({ keyPrefix: 'adm-eligibility', windowMs: 10 * 60 * 1000, max: 60, message: 'Too many checks. Please wait a few minutes.', keyGenerator: userKey }),
  asyncHandler(async (req, res) => {
    const input = z.object({ offeringId: z.string().min(1).max(40), sessionId: z.string().max(40).nullable().optional(), save: z.boolean().default(true) }).parse(req.body);
    res.status(201).json(await checkEligibility(actor(req).id, input));
  }),
);
me.get('/eligibility', asyncHandler(async (req, res) => res.json(await listEligibilityReports(actor(req).id))));
me.get('/eligibility/:id', asyncHandler(async (req, res) => res.json(await getEligibilityReport(actor(req).id, id(req)))));
me.delete('/eligibility/:id', asyncHandler(async (req, res) => res.json(await deleteEligibilityReport(actor(req).id, id(req)))));

me.post(
  '/recommendations',
  rateLimit({ keyPrefix: 'adm-recommend', windowMs: 10 * 60 * 1000, max: 10, message: 'Please wait a few minutes before running the analysis again.', keyGenerator: userKey }),
  asyncHandler(async (req, res) => res.status(201).json(await generateRecommendations(actor(req).id))),
);
me.get('/recommendations/latest', asyncHandler(async (req, res) => res.json({ report: await getLatestRecommendations(actor(req).id) })));
me.get('/recommendations', asyncHandler(async (req, res) => res.json(await listRecommendationReports(actor(req).id))));
me.get('/recommendations/:id', asyncHandler(async (req, res) => res.json(await getRecommendationReport(actor(req).id, id(req)))));

me.get('/analyst', asyncHandler(async (req, res) => {
  const [usage, conversations] = await Promise.all([analystUsage(actor(req)), listConversations(actor(req).id)]);
  res.json({ usage, conversations });
}));
me.get('/analyst/conversations/:id', asyncHandler(async (req, res) => res.json(await getConversation(actor(req).id, id(req)))));
me.delete('/analyst/conversations/:id', asyncHandler(async (req, res) => res.json(await deleteConversation(actor(req).id, id(req)))));
me.post(
  '/analyst/ask',
  rateLimit({ keyPrefix: 'adm-analyst', windowMs: 60 * 1000, max: 6, message: 'Please wait a moment before asking again.', keyGenerator: userKey }),
  asyncHandler(async (req, res) => res.json(await ask(actor(req), askSchema.parse(req.body)))),
);

me.get('/bookings', asyncHandler(async (req, res) => res.json(await listMyBookings(actor(req).id))));
me.get('/bookings/:id', asyncHandler(async (req, res) => res.json(await getMyBooking(actor(req).id, id(req)))));
me.post(
  '/bookings',
  rateLimit({ keyPrefix: 'adm-book', windowMs: 10 * 60 * 1000, max: 10, message: 'Too many booking attempts. Please wait a few minutes.', keyGenerator: userKey }),
  asyncHandler(async (req, res) => res.status(201).json(await createBooking(actor(req), bookingSchema.parse(req.body)))),
);
me.post(
  '/bookings/confirm-payment',
  rateLimit({ keyPrefix: 'adm-confirm', windowMs: 10 * 60 * 1000, max: 30, message: 'Too many checks. Please wait a few minutes.', keyGenerator: userKey }),
  asyncHandler(async (req, res) => {
    const { reference } = z.object({ reference: z.string().trim().min(6).max(100) }).parse(req.body);
    res.json(await confirmBookingPayment(actor(req), reference));
  }),
);
me.post(
  '/bookings/:id/pay',
  rateLimit({ keyPrefix: 'adm-pay', windowMs: 10 * 60 * 1000, max: 10, message: 'Too many payment attempts. Please wait a few minutes.', keyGenerator: userKey }),
  asyncHandler(async (req, res) => res.json(await startBookingPayment(actor(req), id(req)))),
);
me.post('/bookings/:id/cancel', asyncHandler(async (req, res) => {
  const { reason } = z.object({ reason: z.string().trim().max(500).nullable().optional() }).parse(req.body ?? {});
  res.json(await cancelMyBooking(actor(req), id(req), reason ?? null));
}));
me.post('/bookings/:id/reschedule', asyncHandler(async (req, res) => {
  const { slotId } = z.object({ slotId: z.string().min(1).max(40) }).parse(req.body);
  res.json(await rescheduleMyBooking(actor(req), id(req), slotId));
}));
me.post('/bookings/:id/review', asyncHandler(async (req, res) => res.json(await reviewMyBooking(actor(req), id(req), reviewSchema.parse(req.body)))));

me.get('/tickets', asyncHandler(async (req, res) => res.json(await ops.listMyTickets(actor(req).id))));
me.post(
  '/tickets',
  rateLimit({ keyPrefix: 'adm-ticket', windowMs: 60 * 60 * 1000, max: 10, message: 'Too many requests. Please wait a while.', keyGenerator: userKey }),
  asyncHandler(async (req, res) => res.status(201).json(await ops.createTicket(actor(req).id, ops.ticketSchema.parse(req.body)))),
);

// ---------------------------------------------------------------------------
// Consultant workspace
// ---------------------------------------------------------------------------

const consultant = Router();
consultant.use(requireAuth);

consultant.get('/me', asyncHandler(async (req, res) => res.json(await getMyConsultant(actor(req).id))));
consultant.put(
  '/me',
  rateLimit({ keyPrefix: 'adm-consultant-apply', windowMs: 60 * 60 * 1000, max: 20, message: 'Too many updates. Please wait a while.', keyGenerator: userKey }),
  asyncHandler(async (req, res) => res.json(await applyAsConsultant(actor(req), consultantProfileSchema.parse(req.body)))),
);
consultant.get('/slots', asyncHandler(async (req, res) => {
  const range = z.object({ from: z.coerce.date().optional(), to: z.coerce.date().optional() }).parse(req.query);
  res.json(await listMySlots(actor(req).id, range));
}));
consultant.post('/slots', asyncHandler(async (req, res) => res.status(201).json(await addSlots(actor(req).id, slotsSchema.parse(req.body)))));
consultant.delete('/slots/:id', asyncHandler(async (req, res) => res.json(await removeSlot(actor(req).id, id(req)))));
consultant.get('/bookings', asyncHandler(async (req, res) => {
  const { scope } = z.object({ scope: z.enum(['upcoming', 'past', 'all']).default('upcoming') }).parse(req.query);
  res.json(await listConsultantBookings(actor(req).id, scope));
}));
consultant.post('/bookings/:id/complete', asyncHandler(async (req, res) => {
  const { followUp } = z.object({ followUp: z.string().trim().max(4000).nullable().optional() }).parse(req.body ?? {});
  res.json(await completeBooking(actor(req).id, id(req), followUp || null));
}));
consultant.post('/bookings/:id/follow-up', asyncHandler(async (req, res) => {
  const { followUp } = z.object({ followUp: z.string().trim().min(10).max(4000) }).parse(req.body);
  res.json(await saveFollowUp(actor(req).id, id(req), followUp));
}));
consultant.post('/bookings/:id/no-show', asyncHandler(async (req, res) => res.json(await markNoShow(actor(req).id, id(req)))));
consultant.post('/bookings/:id/cancel', asyncHandler(async (req, res) => {
  const { reason } = z.object({ reason: z.string().trim().min(5).max(500) }).parse(req.body);
  res.json(await consultantCancel(actor(req).id, id(req), reason));
}));
consultant.put('/bookings/:id/meeting', asyncHandler(async (req, res) => {
  res.json(await setMeetingUrl(actor(req).id, id(req), meetingSchema.parse(req.body).meetingUrl));
}));

// ---------------------------------------------------------------------------
// Admissions console
// ---------------------------------------------------------------------------

const manage = Router();
manage.use(requireAuth);

const can = requirePermission;

manage.get('/overview', can('analytics.read'), asyncHandler(async (_req, res) => res.json(await ops.getOverview())));
manage.get('/coverage', can('data.read'), asyncHandler(async (req, res) => res.json(await ops.getCoverage(page.extend({ q: text() }).parse(req.query)))));
manage.get('/queue', can('data.read'), asyncHandler(async (req, res) => {
  const query = page.extend({ kind: z.enum(['unverified', 'due', 'outdated']).default('unverified') }).parse(req.query);
  res.json(await data.verificationQueue(query));
}));

// Institutions
manage.get('/institutions', can('data.read'), asyncHandler(async (req, res) => {
  const query = page.extend({ q: text(), status: z.enum(['DRAFT', 'PUBLISHED', 'ARCHIVED']).optional(), verification: z.enum(['UNVERIFIED', 'VERIFIED', 'OFFICIAL', 'OUTDATED']).optional() }).parse(req.query);
  res.json(await data.listInstitutionsForAdmin(query));
}));
manage.post('/institutions', can('data.write'), asyncHandler(async (req, res) => res.status(201).json(await data.createInstitution(data.institutionSchema.parse(req.body)))));
manage.get('/institutions/:id', can('data.read'), asyncHandler(async (req, res) => res.json(await data.getInstitutionForAdmin(id(req)))));
manage.put('/institutions/:id', can('data.write'), asyncHandler(async (req, res) => res.json(await data.updateInstitution(actor(req).id, id(req), data.institutionSchema.parse(req.body)))));
manage.post('/institutions/:id/status', can('data.write'), asyncHandler(async (req, res) => {
  const { status } = z.object({ status: z.enum(['DRAFT', 'PUBLISHED', 'ARCHIVED']) }).parse(req.body);
  res.json(await data.setInstitutionStatus(id(req), status));
}));
manage.delete('/institutions/:id', can('data.delete'), asyncHandler(async (req, res) => res.json(await data.deleteInstitution(id(req)))));
manage.post('/institutions/:id/faculties', can('data.write'), asyncHandler(async (req, res) => res.status(201).json(await data.createFaculty(id(req), data.facultySchema.parse(req.body)))));
manage.put('/faculties/:id', can('data.write'), asyncHandler(async (req, res) => res.json(await data.updateFaculty(id(req), data.facultySchema.parse(req.body)))));
manage.delete('/faculties/:id', can('data.write'), asyncHandler(async (req, res) => res.json(await data.deleteFaculty(id(req)))));
manage.post('/institutions/:id/departments', can('data.write'), asyncHandler(async (req, res) => res.status(201).json(await data.createDepartment(id(req), data.departmentSchema.parse(req.body)))));
manage.put('/departments/:id', can('data.write'), asyncHandler(async (req, res) => res.json(await data.updateDepartment(id(req), data.departmentSchema.parse(req.body)))));
manage.delete('/departments/:id', can('data.write'), asyncHandler(async (req, res) => res.json(await data.deleteDepartment(id(req)))));

// Courses and offerings
manage.get('/courses', can('data.read'), asyncHandler(async (req, res) => res.json(await data.listCoursesForAdmin(page.extend({ q: text(), field: text(80) }).parse(req.query)))));
manage.post('/courses', can('data.write'), asyncHandler(async (req, res) => res.status(201).json(await data.createCourse(data.courseSchema.parse(req.body)))));
manage.put('/courses/:id', can('data.write'), asyncHandler(async (req, res) => res.json(await data.updateCourse(id(req), data.courseSchema.parse(req.body)))));
manage.delete('/courses/:id', can('data.delete'), asyncHandler(async (req, res) => res.json(await data.deleteCourse(id(req)))));
manage.post('/offerings', can('data.write'), asyncHandler(async (req, res) => res.status(201).json(await data.createOffering(data.offeringSchema.parse(req.body)))));
manage.put('/offerings/:id', can('data.write'), asyncHandler(async (req, res) => res.json(await data.updateOffering(actor(req).id, id(req), data.offeringSchema.parse(req.body)))));
manage.delete('/offerings/:id', can('data.delete'), asyncHandler(async (req, res) => res.json(await data.deleteOffering(id(req)))));
manage.get('/offerings/:id/requirements', can('data.read'), asyncHandler(async (req, res) => res.json(await data.getRequirementsForOffering(id(req)))));

// Requirements, cut-offs, formulas, facts, announcements
manage.put('/requirements', can('data.write'), asyncHandler(async (req, res) => res.json(await data.upsertRequirement(actor(req).id, data.requirementSchema.parse(req.body)))));
manage.post('/requirements/:id/copy', can('data.write'), asyncHandler(async (req, res) => {
  const { sessionId } = z.object({ sessionId: z.string().min(1).max(40) }).parse(req.body);
  res.status(201).json(await data.copyRequirement(actor(req).id, id(req), sessionId));
}));
manage.delete('/requirements/:id', can('data.write'), asyncHandler(async (req, res) => res.json(await data.deleteRequirement(id(req)))));

manage.get('/cutoffs', can('data.read'), asyncHandler(async (req, res) => {
  const query = page.extend({ institutionId: text(40), offeringId: text(40), sessionId: text(40), national: z.enum(['true', 'false']).optional().transform((value) => value === 'true') }).parse(req.query);
  res.json(await data.listCutoffsForAdmin(query));
}));
manage.post('/cutoffs', can('data.write'), asyncHandler(async (req, res) => res.status(201).json(await data.createCutoff(data.cutoffSchema.parse(req.body)))));
manage.put('/cutoffs/:id', can('data.write'), asyncHandler(async (req, res) => res.json(await data.updateCutoff(actor(req).id, id(req), data.cutoffSchema.parse(req.body)))));
manage.delete('/cutoffs/:id', can('data.write'), asyncHandler(async (req, res) => res.json(await data.deleteCutoff(id(req)))));

manage.post('/formulas/test', can('data.read'), asyncHandler(async (req, res) => res.json(data.testFormula(data.formulaTestSchema.parse(req.body)))));
manage.post('/formulas', can('data.write'), asyncHandler(async (req, res) => res.status(201).json(await data.createFormula(data.formulaSchema.parse(req.body)))));
manage.put('/formulas/:id', can('data.write'), asyncHandler(async (req, res) => res.json(await data.updateFormula(actor(req).id, id(req), data.formulaSchema.parse(req.body)))));
manage.delete('/formulas/:id', can('data.write'), asyncHandler(async (req, res) => res.json(await data.deleteFormula(id(req)))));

manage.post('/facts', can('data.write'), asyncHandler(async (req, res) => res.status(201).json(await data.createFact(data.factSchema.parse(req.body)))));
manage.put('/facts/:id', can('data.write'), asyncHandler(async (req, res) => res.json(await data.updateFact(actor(req).id, id(req), data.factSchema.parse(req.body)))));
manage.delete('/facts/:id', can('data.write'), asyncHandler(async (req, res) => res.json(await data.deleteFact(id(req)))));

manage.get('/announcements', can('data.read'), asyncHandler(async (req, res) => {
  res.json(await data.listAnnouncementsForAdmin(page.extend({ institutionId: text(40), status: z.enum(['DRAFT', 'PUBLISHED', 'ARCHIVED']).optional() }).parse(req.query)));
}));
manage.post('/announcements', can('data.write'), asyncHandler(async (req, res) => res.status(201).json(await data.createAnnouncement(actor(req).id, data.announcementSchema.parse(req.body)))));
manage.put('/announcements/:id', can('data.write'), asyncHandler(async (req, res) => res.json(await data.updateAnnouncement(actor(req).id, id(req), data.announcementSchema.parse(req.body)))));
manage.post('/announcements/:id/status', can('data.write'), asyncHandler(async (req, res) => {
  const { status } = z.object({ status: z.enum(['PUBLISHED', 'ARCHIVED']) }).parse(req.body);
  res.json(await data.publishAnnouncement(id(req), status));
}));
manage.delete('/announcements/:id', can('data.delete'), asyncHandler(async (req, res) => res.json(await data.deleteAnnouncement(id(req)))));

// Sources and verification
manage.get('/sources', can('data.read'), asyncHandler(async (req, res) => res.json(await data.listSources(page.extend({ q: text() }).parse(req.query)))));
manage.post('/sources', can('data.write'), asyncHandler(async (req, res) => res.status(201).json(await data.createSource(actor(req).id, data.sourceSchema.parse(req.body)))));
manage.put('/sources/:id', can('data.write'), asyncHandler(async (req, res) => res.json(await data.updateSource(id(req), data.sourceSchema.parse(req.body)))));
manage.post('/verify', can('data.verify'), asyncHandler(async (req, res) => res.json(await data.verifyRecord(actor(req).id, data.verifySchema.parse(req.body)))));
manage.get('/verify/history', can('data.read'), asyncHandler(async (req, res) => {
  const query = z.object({ entityType: z.enum(data.ENTITY_TYPES), entityId: z.string().min(1).max(40) }).parse(req.query);
  res.json(await data.verificationHistory(query.entityType, query.entityId));
}));

// Reference data
manage.get('/sessions', can('data.read'), asyncHandler(async (_req, res) => res.json(await getSessions())));
manage.post('/sessions', can('data.write'), asyncHandler(async (req, res) => {
  const { startYear } = z.object({ startYear: z.number().int() }).parse(req.body);
  res.status(201).json(await data.createSession(startYear));
}));
manage.post('/sessions/:id/current', can('data.write'), asyncHandler(async (req, res) => res.json(await data.setCurrentSession(id(req)))));
manage.get('/subjects', can('data.read'), asyncHandler(async (_req, res) => res.json(await getSubjects())));
manage.put('/subjects', can('data.write'), asyncHandler(async (req, res) => res.json(await data.upsertSubject(data.subjectSchema.parse(req.body)))));

// Bulk import and export
manage.post('/import', can('data.write'), asyncHandler(async (req, res) => res.json(await data.importRows(actor(req).id, data.importSchema.parse(req.body)))));
manage.get('/export', can('data.read'), asyncHandler(async (req, res) => {
  const query = z.object({ kind: z.enum(['institutions', 'courses', 'offerings', 'cutoffs', 'requirements']), institutionId: text(40) }).parse(req.query);
  res.json({ kind: query.kind, exportedAt: new Date(), rows: await data.exportRows(query.kind, query.institutionId) });
}));

// Consultants, categories, bookings, payments
manage.get('/consultants', can('consultants.manage'), asyncHandler(async (req, res) => {
  res.json(await ops.listConsultantsForAdmin(page.extend({ status: z.enum(['PENDING', 'APPROVED', 'REJECTED', 'SUSPENDED']).optional() }).parse(req.query)));
}));
manage.post('/consultants/:id/decision', can('consultants.manage'), asyncHandler(async (req, res) => res.json(await ops.decideConsultant(id(req), ops.consultantDecisionSchema.parse(req.body)))));
manage.get('/categories', can('consultants.manage'), asyncHandler(async (_req, res) => res.json(await ops.listAllCategories())));
manage.post('/categories', can('consultants.manage'), asyncHandler(async (req, res) => res.status(201).json(await ops.upsertCategory(null, ops.categorySchema.parse(req.body)))));
manage.put('/categories/:id', can('consultants.manage'), asyncHandler(async (req, res) => res.json(await ops.upsertCategory(id(req), ops.categorySchema.parse(req.body)))));
manage.get('/reviews', can('consultants.manage'), asyncHandler(async (req, res) => res.json(await ops.listReviews(page.parse(req.query)))));
manage.post('/reviews/:id/hidden', can('consultants.manage'), asyncHandler(async (req, res) => {
  const { hidden } = z.object({ hidden: z.boolean() }).parse(req.body);
  res.json(await ops.setReviewHidden(id(req), hidden));
}));

manage.get('/bookings', can('bookings.manage'), asyncHandler(async (req, res) => {
  const query = page.extend({ status: text(30), paymentStatus: text(30), q: text(80) }).parse(req.query);
  res.json(await ops.listBookingsForAdmin(query));
}));
manage.post('/bookings/:id/cancel', can('bookings.manage'), asyncHandler(async (req, res) => {
  const input = z.object({ reason: z.string().trim().min(5).max(500), refund: z.boolean().default(true) }).parse(req.body);
  res.json(await adminCancelBooking(actor(req).id, id(req), input.reason, input.refund));
}));
manage.post('/payments/:id/refund', can('payments.refund'), asyncHandler(async (req, res) => {
  const input = z.object({ amount: z.number().int().min(1).optional(), note: z.string().trim().min(5).max(500) }).parse(req.body);
  res.json(await refundPayment(id(req), { amount: input.amount, note: input.note, byUserId: actor(req).id }));
}));
manage.post('/payments/:id/refunded', can('payments.refund'), asyncHandler(async (req, res) => res.json(await markRefunded(id(req), actor(req).id))));

// Settings and staff
manage.get('/settings', can('analytics.read'), asyncHandler(async (_req, res) => res.json(await getSettings())));
manage.put('/settings', can('settings.manage'), asyncHandler(async (req, res) => res.json(await updateSettings(settingsSchema.partial().parse(req.body), actor(req).id))));
manage.get('/staff', can('staff.manage'), asyncHandler(async (_req, res) => res.json(await ops.listStaff())));
manage.post('/staff', can('staff.manage'), asyncHandler(async (req, res) => res.status(201).json(await ops.grantStaff(actor(req).id, ops.staffSchema.parse(req.body)))));
manage.delete('/staff/:id', can('staff.manage'), asyncHandler(async (req, res) => res.json(await ops.revokeStaff(id(req)))));

// Learners' data: every view is written to the audit log.
manage.get('/students', can('students.read'), asyncHandler(async (req, res) => {
  const query = page.extend({ q: text(80) }).parse(req.query);
  const result = await ops.listStudents(query);
  void auditAdmissions(req, { action: 'ADM_STUDENTS_LISTED', entityType: 'ADM_PROFILE', entityId: 'list', summary: `Viewed the admissions learner list${query.q ? ` (search "${query.q}")` : ''}` });
  res.json(result);
}));
manage.get('/students/:id', can('students.read'), asyncHandler(async (req, res) => {
  const result = await ops.getStudent(id(req));
  void auditAdmissions(req, { action: 'ADM_STUDENT_VIEWED', entityType: 'USER', entityId: result.id, summary: `Viewed ${result.name}'s admissions profile and results` });
  res.json(result);
}));

// "Tell me when it opens" sign-ups: names and WhatsApp numbers, so views are audited.
manage.get('/waitlist', can('students.read'), asyncHandler(async (req, res) => {
  const query = page.extend({ q: text(80) }).parse(req.query);
  const result = await listWaitlist(query);
  void auditAdmissions(req, { action: 'ADM_WAITLIST_LISTED', entityType: 'ADM_WAITLIST', entityId: 'list', summary: `Viewed the opening sign-up list${query.q ? ` (search "${query.q}")` : ''}` });
  res.json(result);
}));
manage.get('/waitlist/export', can('students.read'), asyncHandler(async (req, res) => {
  const rows = await exportWaitlist();
  void auditAdmissions(req, { action: 'ADM_WAITLIST_EXPORTED', entityType: 'ADM_WAITLIST', entityId: 'export', summary: `Downloaded the opening sign-up list (${rows.length} people)` });
  res.json({ exportedAt: new Date(), rows });
}));
manage.delete('/waitlist/:id', can('students.read'), asyncHandler(async (req, res) => {
  const result = await deleteWaitlistEntry(id(req));
  void auditAdmissions(req, { action: 'ADM_WAITLIST_REMOVED', entityType: 'ADM_WAITLIST', entityId: id(req), summary: 'Removed someone from the opening sign-up list' });
  res.json(result);
}));

// Support and audit
manage.get('/tickets', can('tickets.manage'), asyncHandler(async (req, res) => {
  res.json(await ops.listTickets(page.extend({ status: text(20), kind: text(20) }).parse(req.query)));
}));
manage.patch('/tickets/:id', can('tickets.manage'), asyncHandler(async (req, res) => res.json(await ops.updateTicket(actor(req).id, id(req), ops.ticketUpdateSchema.parse(req.body)))));
manage.get('/audit', can('audit.read'), asyncHandler(async (req, res) => res.json(await ops.listAudit(page.extend({ action: text(60) }).parse(req.query)))));

admissionsRoutes.use('/me', me);
admissionsRoutes.use('/consultant', consultant);
admissionsRoutes.use('/manage', manage);
admissionsRoutes.use('/', publicRoutes);
