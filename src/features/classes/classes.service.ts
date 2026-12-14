import { PlanPurchaseStatus, Prisma, Role } from '@prisma/client';
import { env } from '../../config/env';
import { AppError } from '../../lib/http';
import { prisma } from '../../lib/prisma';
import { AuditCategory, recordActivity } from '../audit/audit.service';
import { getPlan, subscriptionOf } from '../billing/billing.service';
import { getRules, invalidatePlans } from '../billing/plans';
import { lockPlan } from '../billing/pro-bonus';
import { lagosDay } from '../quiz/quiz.service';
import { goalOf, isAutoOn, worded } from '../messages/auto';
import { deliver, messageEmail } from '../messages/deliver';
import { emailsAllowed, isQuietHour, type Learner } from '../nudges/nudges';
import { unsubscribeLink } from '../reminders/reminders.service';
import {
  CLASS_DEPARTMENTS,
  classFit,
  defaultMonthPlan,
  joinWindow,
  monthRange,
  weakerCore,
  type ClassDepartment,
  type ClassKind,
  type Placement,
} from './classes.rules';
import { ProductEvent, trackEvent } from '../metrics/events';


type Actor = { id: string; role: Role; email: string };

const DAY_MS = 24 * 60 * 60 * 1000;
const UPCOMING_DAYS = 14;

const classInclude = {
  teacher: { select: { id: true, firstName: true, lastName: true } },
  _count: { select: { attendance: true } },
} satisfies Prisma.LiveClassInclude;

type ClassRow = Prisma.LiveClassGetPayload<{ include: typeof classInclude }>;

function teacherName(row: ClassRow) {
  return row.teacher ? `${row.teacher.firstName} ${row.teacher.lastName}`.trim() : null;
}

function adminView(row: ClassRow) {
  return {
    id: row.id,
    kind: row.kind as ClassKind,
    department: row.department as ClassDepartment | null,
    subjectName: row.subjectName,
    topic: row.topic,
    startsAt: row.startsAt,
    durationMins: row.durationMins,
    teacherId: row.teacherId,
    teacherName: teacherName(row),
    meetLink: row.meetLink,
    published: row.published,
    cancelledAt: row.cancelledAt,
    recordingUrl: row.recordingUrl,
    notesUrl: row.notesUrl,
    notes: row.notes,
    attended: row._count.attendance,
  };
}

// ---------------------------------------------------------------------------
// Who is on Pro, and where each learner is placed
// ---------------------------------------------------------------------------

/** Learners whose Pro (grace days and free days from an invite included) is on now. */
export async function listProLearners(now = new Date()) {
  const { graceDays } = await getRules();
  const users = await prisma.user.findMany({
    where: {
      role: { in: [Role.STUDENT, Role.PARENT] },
      status: 'ACTIVE',
      OR: [
        {
          planPurchases: {
            some: { status: PlanPurchaseStatus.PAID, refundedAt: null, endsAt: { gt: new Date(now.getTime() - graceDays * DAY_MS) } },
          },
        },
        { proBonuses: { some: { cancelledAt: null, endsAt: { gt: now } } } },
      ],
    },
    select: {
      id: true,
      role: true,
      name: true,
      email: true,
      emailRemindersOff: true,
      learnerProfile: { select: { department: true } },
      planPurchases: {
        where: { status: PlanPurchaseStatus.PAID },
        select: { product: true, startsAt: true, endsAt: true, paidAt: true, refundedAt: true },
      },
      proBonuses: { where: { cancelledAt: null }, select: { startsAt: true, endsAt: true, cancelledAt: true } },
    },
  });
  return users.filter((user) => subscriptionOf(user.planPurchases, graceDays, now, user.proBonuses).plan === 'PRO');
}

/** Each learner's placement: department from their details, core class from their results. */
export async function placementsFor(users: Array<{ id: string; learnerProfile: { department: string | null } | null }>) {
  if (users.length === 0) return new Map<string, Placement>();
  const stats = await prisma.userTopicStat.findMany({
    where: {
      userId: { in: users.map((user) => user.id) },
      topic: { subject: { slug: { in: ['mathematics', 'use-of-english'] } } },
    },
    select: { userId: true, learnerId: true, attempted: true, correct: true, topic: { select: { subject: { select: { slug: true } } } } },
  });
  const totals = new Map<string, { maths: { attempted: number; correct: number }; english: { attempted: number; correct: number } }>();
  for (const stat of stats) {
    if (stat.learnerId !== stat.userId) continue;
    const row = totals.get(stat.userId) ?? { maths: { attempted: 0, correct: 0 }, english: { attempted: 0, correct: 0 } };
    const bucket = stat.topic.subject.slug === 'mathematics' ? row.maths : row.english;
    bucket.attempted += stat.attempted;
    bucket.correct += stat.correct;
    totals.set(stat.userId, row);
  }
  return new Map(
    users.map((user) => {
      const department = user.learnerProfile?.department;
      return [
        user.id,
        {
          department: (CLASS_DEPARTMENTS as readonly string[]).includes(department ?? '') ? (department as ClassDepartment) : null,
          core: weakerCore(totals.get(user.id) ?? {}),
        } satisfies Placement,
      ];
    }),
  );
}

async function placementOf(userId: string) {
  const profile = await prisma.learnerProfile.findUnique({ where: { userId }, select: { department: true } });
  return (await placementsFor([{ id: userId, learnerProfile: profile }])).get(userId)!;
}

// ---------------------------------------------------------------------------
// Admin: the timetable
// ---------------------------------------------------------------------------

export async function getTimetable(month: string) {
  const { start, end } = monthRange(month);
  const now = new Date();
  const [classes, rules, teachers, proLearners] = await Promise.all([
    prisma.liveClass.findMany({ where: { startsAt: { gte: start, lt: end } }, orderBy: [{ startsAt: 'asc' }, { department: 'asc' }], include: classInclude }),
    getRules(),
    prisma.teacherProfile.findMany({
      where: { status: 'ACTIVE' },
      orderBy: { firstName: 'asc' },
      select: { id: true, firstName: true, lastName: true, subjects: true },
    }),
    listProLearners(now),
  ]);

  const placements = await placementsFor(proLearners);
  const fill = { SCIENCE: 0, ARTS: 0, COMMERCIAL: 0, NONE: 0, MATHS: 0, ENGLISH: 0 };
  for (const placement of placements.values()) {
    fill[placement.department ?? 'NONE'] += 1;
    fill[placement.core] += 1;
  }

  return {
    month,
    cycleStartsAt: rules.cycleStartsAt,
    classes: classes.map(adminView),
    teachers: teachers.map((teacher) => ({ id: teacher.id, name: `${teacher.firstName} ${teacher.lastName}`.trim(), subjects: teacher.subjects })),
    fill: { proLearners: proLearners.length, ...fill },
  };
}

export async function setCycleStart(actor: Actor, cycleStartsAt: Date | null) {
  await prisma.billingSettings.upsert({
    where: { id: 'default' },
    create: { id: 'default', cycleStartsAt },
    update: { cycleStartsAt },
  });
  invalidatePlans();
  recordActivity({
    actor,
    action: 'CLASS_CYCLE_START_SET',
    entityType: 'BILLING_SETTINGS',
    entityId: 'default',
    category: AuditCategory.ADMIN,
    summary: cycleStartsAt ? `Set the first class cycle to start on ${lagosDay(cycleStartsAt)}` : 'Cleared the first class cycle start date',
  });
  return { cycleStartsAt };
}

export type SeriesDefaults = Partial<Record<'MATHS' | 'ENGLISH' | ClassDepartment | 'MOCK_REVIEW', { teacherId?: string | null; meetLink?: string | null }>>;

function seriesKey(row: { kind: string; department: string | null }) {
  return (row.kind === 'DEPARTMENT' ? row.department : row.kind) as keyof SeriesDefaults;
}

/**
 * Adds the month's classes from the default pattern, as a draft. Classes that
 * already exist at the same time are kept as they are. Teacher and Meet link
 * come from `series`, or else from the same series' latest class.
 */
export async function generateMonth(actor: Actor, input: { month: string; mockReview: boolean; series: SeriesDefaults }) {
  const rules = await getRules();
  const planned = defaultMonthPlan(input.month, { mockReview: input.mockReview, from: rules.cycleStartsAt });
  const { start, end } = monthRange(input.month);
  const existing = await prisma.liveClass.findMany({ where: { startsAt: { gte: start, lt: end } }, select: { kind: true, department: true, startsAt: true } });
  const taken = new Set(existing.map((row) => `${row.kind}|${row.department ?? ''}|${row.startsAt.getTime()}`));

  const previous = await prisma.liveClass.findMany({
    where: { startsAt: { lt: start } },
    orderBy: { startsAt: 'desc' },
    take: 60,
    select: { kind: true, department: true, teacherId: true, meetLink: true },
  });
  const carried = new Map<string, { teacherId: string | null; meetLink: string | null }>();
  for (const row of previous) if (!carried.has(seriesKey(row))) carried.set(seriesKey(row), row);

  const rows = planned
    .filter((row) => !taken.has(`${row.kind}|${row.department ?? ''}|${row.startsAt.getTime()}`))
    .map((row) => {
      const given = input.series[seriesKey(row)];
      const before = carried.get(seriesKey(row));
      return {
        ...row,
        teacherId: given?.teacherId ?? before?.teacherId ?? null,
        meetLink: given?.meetLink ?? before?.meetLink ?? null,
      };
    });
  if (rows.length > 0) await prisma.liveClass.createMany({ data: rows });

  recordActivity({
    actor,
    action: 'CLASS_MONTH_GENERATED',
    entityType: 'LIVE_CLASS',
    entityId: input.month,
    category: AuditCategory.ADMIN,
    summary: `Added ${rows.length} class(es) to the ${input.month} timetable`,
  });
  return { added: rows.length };
}

export type ClassInput = {
  kind?: ClassKind;
  department?: ClassDepartment | null;
  subjectName?: string;
  topic?: string | null;
  startsAt?: Date;
  durationMins?: number;
  teacherId?: string | null;
  meetLink?: string | null;
  cancelled?: boolean;
};

export async function createClass(actor: Actor, input: Required<Pick<ClassInput, 'kind' | 'subjectName' | 'startsAt'>> & ClassInput) {
  if (input.kind === 'DEPARTMENT' && !input.department) throw new AppError(400, 'Choose the department for a department class.');
  const row = await prisma.liveClass.create({
    data: {
      kind: input.kind,
      department: input.kind === 'DEPARTMENT' ? input.department ?? null : null,
      subjectName: input.subjectName,
      topic: input.topic ?? null,
      startsAt: input.startsAt,
      durationMins: input.durationMins ?? 60,
      teacherId: input.teacherId ?? null,
      meetLink: input.meetLink ?? null,
    },
    include: classInclude,
  });
  recordActivity({ actor, action: 'CLASS_CREATED', entityType: 'LIVE_CLASS', entityId: row.id, category: AuditCategory.ADMIN, summary: `Added a ${row.subjectName} class on ${lagosDay(row.startsAt)}` });
  return adminView(row);
}

export async function updateClass(actor: Actor, id: string, input: ClassInput) {
  const current = await prisma.liveClass.findUnique({ where: { id } });
  if (!current) throw new AppError(404, 'Class not found.');
  const row = await prisma.liveClass.update({
    where: { id },
    data: {
      subjectName: input.subjectName,
      topic: input.topic,
      startsAt: input.startsAt,
      durationMins: input.durationMins,
      teacherId: input.teacherId,
      meetLink: input.meetLink,
      ...(input.cancelled === undefined ? {} : { cancelledAt: input.cancelled ? current.cancelledAt ?? new Date() : null }),
      // A new time needs a new reminder.
      ...(input.startsAt && input.startsAt.getTime() !== current.startsAt.getTime() ? { reminderSentAt: null } : {}),
    },
    include: classInclude,
  });
  recordActivity({ actor, action: 'CLASS_UPDATED', entityType: 'LIVE_CLASS', entityId: id, category: AuditCategory.ADMIN, summary: `Changed the ${row.subjectName} class on ${lagosDay(row.startsAt)}` });
  return adminView(row);
}

export async function deleteClass(actor: Actor, id: string) {
  const row = await prisma.liveClass.findUnique({ where: { id }, include: classInclude });
  if (!row) throw new AppError(404, 'Class not found.');
  if (row._count.attendance > 0) throw new AppError(409, 'Learners have joined this class, so it cannot be deleted. Cancel it instead.');
  await prisma.liveClass.delete({ where: { id } });
  recordActivity({ actor, action: 'CLASS_DELETED', entityType: 'LIVE_CLASS', entityId: id, category: AuditCategory.ADMIN, summary: `Deleted the ${row.subjectName} class on ${lagosDay(row.startsAt)}` });
  return { deleted: true };
}

/** Learners see a month's classes only once it is published. */
export async function publishMonth(actor: Actor, month: string) {
  const { start, end } = monthRange(month);
  const missing = await prisma.liveClass.count({ where: { startsAt: { gte: start, lt: end }, cancelledAt: null, OR: [{ meetLink: null }, { teacherId: null }] } });
  if (missing > 0) {
    throw new AppError(400, `${missing} class(es) this month still need a teacher or a Meet link. Add them, or cancel those classes, then publish.`);
  }
  const result = await prisma.liveClass.updateMany({ where: { startsAt: { gte: start, lt: end }, published: false }, data: { published: true } });
  recordActivity({ actor, action: 'CLASS_MONTH_PUBLISHED', entityType: 'LIVE_CLASS', entityId: month, category: AuditCategory.ADMIN, summary: `Published the ${month} timetable (${result.count} class(es))` });
  return { published: result.count };
}

/** Who joined a class, and which placed Pro learners did not. */
export async function classAttendance(id: string, viewer?: { teacherUserId: string }) {
  const row = await prisma.liveClass.findUnique({
    where: { id },
    include: { ...classInclude, attendance: { orderBy: { joinedAt: 'asc' }, include: { user: { select: { id: true, name: true, email: true } } } } },
  });
  if (!row) throw new AppError(404, 'Class not found.');
  if (viewer) await assertTeaches(viewer.teacherUserId, row.teacherId);

  const learners = await listProLearners(row.startsAt);
  const placements = await placementsFor(learners);
  const joined = new Set(row.attendance.map((entry) => entry.userId));
  const missed = learners
    .filter((learner) => classFit(row, placements.get(learner.id)!) === 'PLACED' && !joined.has(learner.id))
    .map((learner) => ({ id: learner.id, name: learner.name }));

  return {
    class: adminView(row),
    joined: row.attendance.map((entry) => ({ id: entry.user.id, name: entry.user.name, joinedAt: entry.joinedAt })),
    missed,
  };
}

// ---------------------------------------------------------------------------
// Teachers: their classes, recordings and notes
// ---------------------------------------------------------------------------

async function teacherIdOf(userId: string) {
  const profile = await prisma.teacherProfile.findUnique({ where: { userId }, select: { id: true } });
  if (!profile) throw new AppError(403, 'Only teachers can do this.');
  return profile.id;
}

async function assertTeaches(userId: string, teacherId: string | null) {
  if ((await teacherIdOf(userId)) !== teacherId) throw new AppError(403, 'This is not one of your classes.');
}

export async function teacherClasses(userId: string, now = new Date()) {
  const teacherId = await teacherIdOf(userId);
  const rows = await prisma.liveClass.findMany({
    where: { teacherId, published: true, startsAt: { gte: new Date(now.getTime() - 30 * DAY_MS), lt: new Date(now.getTime() + 35 * DAY_MS) } },
    orderBy: { startsAt: 'asc' },
    include: classInclude,
  });
  return { classes: rows.map(adminView) };
}

/**
 * The teacher (or an admin) adds the recording and notes. Learners placed in
 * the class who did not join are then told, once, where to catch up.
 */
export async function addRecording(
  actor: Actor,
  id: string,
  input: { recordingUrl?: string | null; notesUrl?: string | null; notes?: string | null },
  now = new Date(),
) {
  const current = await prisma.liveClass.findUnique({ where: { id } });
  if (!current) throw new AppError(404, 'Class not found.');
  if (actor.role !== Role.ADMIN) await assertTeaches(actor.id, current.teacherId);

  const hasSomething = Boolean(input.recordingUrl || input.notesUrl || input.notes);
  const row = await prisma.liveClass.update({
    where: { id },
    data: {
      recordingUrl: input.recordingUrl ?? null,
      notesUrl: input.notesUrl ?? null,
      notes: input.notes ?? null,
      recordingAddedAt: hasSomething ? current.recordingAddedAt ?? now : null,
    },
    include: classInclude,
  });
  recordActivity({ actor, action: 'CLASS_RECORDING_ADDED', entityType: 'LIVE_CLASS', entityId: id, category: AuditCategory.TUTORING, summary: `Added the recording and notes for ${row.subjectName} on ${lagosDay(row.startsAt)}` });

  // Added late in the evening: learners hear about it in the morning.
  if (hasSomething && row.published && !row.cancelledAt && !isQuietHour(now)) await tellWhoMissed(row);
  return adminView(row);
}

/** Morning catch-up for recordings added between 9 pm and 7 am. */
export async function tellWhoMissedLater(now = new Date()) {
  if (isQuietHour(now)) return;
  const rows = await prisma.liveClass.findMany({
    where: { published: true, cancelledAt: null, missedSentAt: null, recordingAddedAt: { gte: new Date(now.getTime() - DAY_MS) } },
    include: classInclude,
  });
  for (const row of rows) await tellWhoMissed(row);
}

/** One class message to one learner, in the admin's words if they changed them. */
export async function sendClassMessage(
  kind: 'class_reminder' | 'missed_class',
  learner: Learner,
  message: { title: string; body: string; cta: string; path: string },
  vars: Record<string, string>,
  now = new Date(),
) {
  const { message: final, edited } = await worded(kind, learner, message, vars);
  return deliver(
    learner,
    {
      ...final,
      kind,
      goal: goalOf(kind),
      inApp: true,
      email: emailsAllowed(learner) && (edited ? messageEmail(learner, final) : classEmail(learner, final)),
    },
    now,
  );
}

async function tellWhoMissed(row: ClassRow) {
  if (!(await isAutoOn('missed_class'))) return;
  const claimed = await prisma.liveClass.updateMany({ where: { id: row.id, missedSentAt: null }, data: { missedSentAt: new Date() } });
  if (claimed.count === 0) return;

  const learners = await listProLearners(row.startsAt);
  const placements = await placementsFor(learners);
  const joined = new Set((await prisma.liveClassAttendance.findMany({ where: { classId: row.id }, select: { userId: true } })).map((entry) => entry.userId));
  const missed = learners.filter((learner) => classFit(row, placements.get(learner.id)!) === 'PLACED' && !joined.has(learner.id));
  if (missed.length === 0) return;

  const path = `/student/classes/${row.id}`;
  const title = `You missed ${row.subjectName}`;
  const body = `Notes and recording are ready${row.topic ? ` for ${row.topic}` : ''}. Watch it before the next class.`;
  for (const learner of missed) {
    await sendClassMessage('missed_class', learner, { title, body, cta: 'Watch the recording', path }, { subject: row.subjectName });
  }
}

// ---------------------------------------------------------------------------
// Learners: their classes, joining, catching up
// ---------------------------------------------------------------------------

/**
 * The free taster: a student who has never paid can join one live class, the
 * first one they choose, before deciding on Pro. `classId` is the class they
 * used it on, so they can open that one again if they drop out of the call.
 */
type Taster = { open: boolean; classId: string | null };
const NO_TASTER: Taster = { open: false, classId: null };

async function tasterOf(db: Prisma.TransactionClient, userId: string): Promise<Taster> {
  const [learner, joined] = await Promise.all([
    db.user.count({
      where: { id: userId, role: { in: [Role.STUDENT, Role.PARENT] }, planPurchases: { none: { status: PlanPurchaseStatus.PAID } } },
    }),
    db.liveClassAttendance.findMany({ where: { userId }, take: 2, select: { classId: true } }),
  ]);
  if (learner === 0 || joined.length > 1) return NO_TASTER;
  return joined.length === 0 ? { open: true, classId: null } : { open: false, classId: joined[0].classId };
}

const tasterCovers = (taster: Taster, classId: string) => taster.open || taster.classId === classId;

function learnerView(row: ClassRow, fit: 'PLACED' | 'OPTIONAL', now: Date, attended: boolean, taster: Taster) {
  const window = joinWindow(row, now);
  return {
    id: row.id,
    kind: row.kind as ClassKind,
    department: row.department,
    subjectName: row.subjectName,
    topic: row.topic,
    startsAt: row.startsAt,
    durationMins: row.durationMins,
    teacherName: teacherName(row),
    cancelled: Boolean(row.cancelledAt),
    placed: fit === 'PLACED',
    joinOpensAt: window.opens,
    joinState: row.cancelledAt ? ('CANCELLED' as const) : window.state,
    attended,
    // A free learner may join this one without Pro.
    freeToJoin: tasterCovers(taster, row.id),
    hasRecording: Boolean(row.recordingUrl || row.notesUrl || row.notes),
  };
}

export async function myClasses(userId: string, now = new Date()) {
  const [plan, placement] = await Promise.all([getPlan(userId, now), placementOf(userId)]);
  const taster = plan.plan === 'PRO' ? NO_TASTER : await tasterOf(prisma, userId);
  const monthStart = new Date(`${lagosDay(now).slice(0, 7)}-01T00:00:00+01:00`);
  const rows = await prisma.liveClass.findMany({
    where: { published: true, startsAt: { gte: monthStart, lt: new Date(now.getTime() + UPCOMING_DAYS * DAY_MS) } },
    orderBy: { startsAt: 'asc' },
    include: classInclude,
  });
  const attended = new Set(
    (await prisma.liveClassAttendance.findMany({ where: { userId, classId: { in: rows.map((row) => row.id) } }, select: { classId: true } })).map(
      (entry) => entry.classId,
    ),
  );

  const mine = rows.flatMap((row) => {
    const fit = classFit(row, placement);
    return fit ? [learnerView(row, fit, now, attended.has(row.id), taster)] : [];
  });
  const upcoming = mine.filter((row) => row.joinState === 'NOT_YET' || row.joinState === 'OPEN' || (row.joinState === 'CANCELLED' && row.startsAt > now));
  const earlier = mine.filter((row) => row.startsAt <= now && row.joinState === 'ENDED').reverse();

  return {
    isPro: plan.plan === 'PRO',
    // The free class has not been used yet.
    freeClass: taster.open,
    placement,
    next: upcoming.find((row) => row.placed && !row.cancelled) ?? null,
    upcoming,
    earlier,
  };
}

async function learnerClass(userId: string, id: string) {
  const row = await prisma.liveClass.findUnique({ where: { id }, include: classInclude });
  if (!row || !row.published) throw new AppError(404, 'Class not found.');
  const placement = await placementOf(userId);
  const fit = classFit(row, placement);
  if (!fit) throw new AppError(403, 'This class is for another department.');
  return { row, fit };
}

/** One class, with the recording and notes once they are added. Pro only. */
export async function getMyClass(userId: string, id: string, now = new Date()) {
  const { row, fit } = await learnerClass(userId, id);
  const plan = await getPlan(userId, now);
  const attended = (await prisma.liveClassAttendance.count({ where: { classId: id, userId } })) > 0;
  const taster = plan.plan === 'PRO' ? NO_TASTER : await tasterOf(prisma, userId);
  const view = learnerView(row, fit, now, attended, taster);
  return {
    ...view,
    isPro: plan.plan === 'PRO',
    recordingUrl: plan.plan === 'PRO' ? row.recordingUrl : null,
    notesUrl: plan.plan === 'PRO' ? row.notesUrl : null,
    notes: plan.plan === 'PRO' ? row.notes : null,
  };
}

/**
 * Records attendance and hands back the Meet link. The link is only ever given
 * out here, from 10 minutes before the class until it ends, to a Pro learner or
 * to a new one using their free class.
 */
export async function joinClass(user: { id: string; role: Role }, id: string, now = new Date()) {
  const { row } = await learnerClass(user.id, id);
  if (row.cancelledAt) throw new AppError(409, 'This class was cancelled.');
  const isPro = (await getPlan(user.id, now)).plan === 'PRO';
  const needsPro = () => new AppError(402, 'Live classes are part of Pro.', 'PRO_REQUIRED');
  if (!isPro && !tasterCovers(await tasterOf(prisma, user.id), id)) throw needsPro();
  const window = joinWindow(row, now);
  if (window.state === 'NOT_YET') throw new AppError(409, 'Join opens 10 minutes before the class starts.', 'NOT_OPEN_YET');
  if (window.state === 'ENDED') throw new AppError(409, 'This class has ended. The recording will be up the same evening.', 'CLASS_ENDED');
  if (!row.meetLink) throw new AppError(409, 'The link for this class is not ready yet. Please tell us on WhatsApp.');

  // The first join is the attendance; opening the link again later is not a new one.
  const count = await prisma.$transaction(async (db) => {
    if (!isPro) {
      // Checked again under a lock, so two classes at once do not both count as the free one.
      await lockPlan(db, user.id);
      if (!tasterCovers(await tasterOf(db, user.id), id)) throw needsPro();
    }
    const added = await db.liveClassAttendance.createMany({
      data: [{ classId: id, userId: user.id, joinedAt: now }],
      skipDuplicates: true,
    });
    return added.count;
  });
  if (count === 1) {
    trackEvent({
      user,
      event: ProductEvent.CLASS_JOINED,
      entityType: 'LIVE_CLASS',
      entityId: id,
      summary: `Joined the ${row.subjectName} class${row.topic ? ` (${row.topic})` : ''}${isPro ? '' : ' as their free class'}`,
      metadata: { kind: row.kind, department: row.department, subject: row.subjectName, startsAt: row.startsAt.toISOString(), freeClass: !isPro },
    });
  }
  return { meetLink: row.meetLink };
}

// ---------------------------------------------------------------------------
// Public: the timetable strip on the pricing page (no links)
// ---------------------------------------------------------------------------

export async function publicTimetable(now = new Date()) {
  const rows = await prisma.liveClass.findMany({
    where: { published: true, cancelledAt: null, startsAt: { gte: now, lt: new Date(now.getTime() + UPCOMING_DAYS * DAY_MS) } },
    orderBy: { startsAt: 'asc' },
    take: 40,
    select: { kind: true, department: true, subjectName: true, topic: true, startsAt: true },
  });
  return { classes: rows, nextStartsAt: rows[0]?.startsAt ?? null };
}

// ---------------------------------------------------------------------------
// Email
// ---------------------------------------------------------------------------

function escapeHtml(value: string) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

export function classEmail(user: { id: string; email: string; name: string }, message: { title: string; body: string; cta: string; path: string }) {
  const firstName = user.name.trim().split(/\s+/)[0] || 'there';
  const link = `${env.FRONTEND_URL.replace(/\/$/, '')}${message.path}`;
  const stopLink = unsubscribeLink(user.id);
  return {
    to: user.email,
    subject: message.title,
    text: [`Hi ${firstName},`, '', `${message.title}.`, message.body, '', `${message.cta}: ${link}`, '', `Stop these reminders: ${stopLink}`].join('\n'),
    html: `<div style="background:#f4f8fb;padding:24px 12px;font-family:Arial,Helvetica,sans-serif;color:#1f2937">
  <div style="max-width:480px;margin:0 auto;background:#ffffff;border-radius:16px;padding:28px">
    <p style="margin:0 0 20px;font-size:20px;font-weight:700;color:#044272">DoLearnn</p>
    <p style="margin:0 0 8px;font-size:16px">Hi ${escapeHtml(firstName)},</p>
    <h1 style="margin:0 0 12px;font-size:22px;line-height:1.3;color:#022a49">${escapeHtml(message.title)}</h1>
    <p style="margin:0 0 24px;font-size:16px;line-height:1.6">${escapeHtml(message.body)}</p>
    <a href="${link}" style="display:inline-block;background:#044272;color:#ffffff;text-decoration:none;font-weight:700;padding:13px 24px;border-radius:999px">${escapeHtml(message.cta)}</a>
  </div>
  <p style="max-width:480px;margin:16px auto 0;font-size:12px;line-height:1.6;color:#6b7280;text-align:center">
    You get this because you are on DoLearnn Pro. <a href="${stopLink}" style="color:#6b7280">Stop these reminders</a>
  </p>
</div>`,
  };
}
