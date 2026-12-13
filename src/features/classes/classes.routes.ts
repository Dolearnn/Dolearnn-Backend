import { Router } from 'express';
import { Role } from '@prisma/client';
import { z } from 'zod';
import { asyncHandler } from '../../lib/http';
import { requireAuth, requireRole } from '../../middleware/auth';
import { teacherSelfChecks } from '../week/week.service';
import { CLASS_DEPARTMENTS, CLASS_KINDS } from './classes.rules';
import {
  addRecording,
  classAttendance,
  createClass,
  deleteClass,
  generateMonth,
  getMyClass,
  getTimetable,
  joinClass,
  myClasses,
  publicTimetable,
  publishMonth,
  setCycleStart,
  teacherClasses,
  updateClass,
} from './classes.service';

const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Month must look like 2027-01');
const id = z.object({ id: z.string().trim().min(1).max(64) });
const link = z
  .string()
  .trim()
  .url('Paste the full link, starting with https://')
  .max(500)
  .refine((value) => value.startsWith('https://'), 'Paste the full link, starting with https://');
const meetLink = link.refine((value) => /^https:\/\/meet\.google\.com\//.test(value), 'Use a Google Meet link (https://meet.google.com/...)');
const optional = <T extends z.ZodTypeAny>(schema: T) => z.union([schema, z.literal('').transform(() => null), z.null()]).optional();

const classFields = z.object({
  kind: z.enum(CLASS_KINDS).optional(),
  department: z.enum(CLASS_DEPARTMENTS).nullable().optional(),
  subjectName: z.string().trim().min(2).max(80).optional(),
  topic: optional(z.string().trim().max(160)),
  startsAt: z.coerce.date().optional(),
  durationMins: z.coerce.number().int().min(15).max(240).optional(),
  teacherId: optional(z.string().trim().min(1).max(64)),
  meetLink: optional(meetLink),
  cancelled: z.boolean().optional(),
});

const recordingFields = z.object({
  recordingUrl: optional(link),
  notesUrl: optional(link),
  notes: optional(z.string().trim().max(4000)),
});

/** /api/classes: learners. */
export const classRoutes = Router();

classRoutes.get(
  '/public',
  asyncHandler(async (_req, res) => {
    res.set('Cache-Control', 'public, max-age=300');
    res.json(await publicTimetable());
  }),
);

classRoutes.use(requireAuth);

classRoutes.get(
  '/mine',
  asyncHandler(async (req, res) => {
    res.json(await myClasses(req.user!.id));
  }),
);

classRoutes.get(
  '/:id',
  asyncHandler(async (req, res) => {
    res.json(await getMyClass(req.user!.id, id.parse(req.params).id));
  }),
);

classRoutes.post(
  '/:id/join',
  asyncHandler(async (req, res) => {
    res.json(await joinClass(req.user!, id.parse(req.params).id));
  }),
);

/** /api/teacher/classes */
export const teacherClassRoutes = Router();
teacherClassRoutes.use(requireAuth, requireRole(Role.TEACHER));

teacherClassRoutes.get(
  '/',
  asyncHandler(async (req, res) => {
    res.json(await teacherClasses(req.user!.id));
  }),
);

teacherClassRoutes.get(
  '/self-checks',
  asyncHandler(async (req, res) => {
    res.json(await teacherSelfChecks(req.user!.id));
  }),
);

teacherClassRoutes.get(
  '/:id/attendance',
  asyncHandler(async (req, res) => {
    res.json(await classAttendance(id.parse(req.params).id, { teacherUserId: req.user!.id }));
  }),
);

teacherClassRoutes.put(
  '/:id/recording',
  asyncHandler(async (req, res) => {
    res.json(await addRecording(req.user!, id.parse(req.params).id, recordingFields.parse(req.body)));
  }),
);

/** /api/admin/classes (admin only; mounted behind the admin guard). */
export const classAdminRoutes = Router();

classAdminRoutes.get(
  '/',
  asyncHandler(async (req, res) => {
    const query = z.object({ month }).parse(req.query);
    res.json(await getTimetable(query.month));
  }),
);

classAdminRoutes.put(
  '/cycle-start',
  asyncHandler(async (req, res) => {
    const { cycleStartsAt } = z
      .object({ cycleStartsAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable() })
      .parse(req.body);
    res.json(await setCycleStart(req.user!, cycleStartsAt ? new Date(`${cycleStartsAt}T00:00:00+01:00`) : null));
  }),
);

const series = z.object({ teacherId: optional(z.string().trim().min(1).max(64)), meetLink: optional(meetLink) });

classAdminRoutes.post(
  '/generate',
  asyncHandler(async (req, res) => {
    const input = z
      .object({
        month,
        mockReview: z.boolean().default(false),
        series: z
          .object({
            MATHS: series.optional(),
            ENGLISH: series.optional(),
            SCIENCE: series.optional(),
            ARTS: series.optional(),
            COMMERCIAL: series.optional(),
            MOCK_REVIEW: series.optional(),
          })
          .default({}),
      })
      .parse(req.body);
    res.status(201).json(await generateMonth(req.user!, input));
  }),
);

classAdminRoutes.post(
  '/publish',
  asyncHandler(async (req, res) => {
    res.json(await publishMonth(req.user!, z.object({ month }).parse(req.body).month));
  }),
);

classAdminRoutes.post(
  '/',
  asyncHandler(async (req, res) => {
    const input = classFields.extend({ kind: z.enum(CLASS_KINDS), subjectName: z.string().trim().min(2).max(80), startsAt: z.coerce.date() }).parse(req.body);
    res.status(201).json(await createClass(req.user!, input));
  }),
);

classAdminRoutes.patch(
  '/:id',
  asyncHandler(async (req, res) => {
    res.json(await updateClass(req.user!, id.parse(req.params).id, classFields.parse(req.body)));
  }),
);

classAdminRoutes.delete(
  '/:id',
  asyncHandler(async (req, res) => {
    res.json(await deleteClass(req.user!, id.parse(req.params).id));
  }),
);

classAdminRoutes.get(
  '/:id/attendance',
  asyncHandler(async (req, res) => {
    res.json(await classAttendance(id.parse(req.params).id));
  }),
);

classAdminRoutes.put(
  '/:id/recording',
  asyncHandler(async (req, res) => {
    res.json(await addRecording(req.user!, id.parse(req.params).id, recordingFields.parse(req.body)));
  }),
);
