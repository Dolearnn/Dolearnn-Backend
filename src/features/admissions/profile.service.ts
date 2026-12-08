import { AdmBookingStatus, AdmPublishStatus, type Prisma } from '@prisma/client';
import { z } from 'zod';
import { AppError } from '../../lib/http';
import { prisma } from '../../lib/prisma';
import { isValidGrade, normaliseGrade } from './engine/grades';
import { loadProfile, profileInclude, type LoadedProfile } from './data';
import { examBodyEnum, institutionTypeEnum, ownershipEnum } from './schemas';
import { getSessions, getSubjects, NIGERIAN_STATES, toNumber } from './shared';

/*
 * The learner's academic profile: UTME, O'Level and Post-UTME results and
 * preferences, plus saved institutions, courses and shortlist. Private to the
 * learner; staff can see it only through the audited admin route.
 */

const thisYear = () => new Date().getFullYear();

export const profileSchema = z.object({
  consent: z.literal(true).optional(),
  stateOfOrigin: z.enum(NIGERIAN_STATES).nullable().optional(),
  preferredStates: z.array(z.enum(NIGERIAN_STATES)).max(10).optional(),
  preferredTypes: z.array(institutionTypeEnum).max(5).optional(),
  preferredOwnership: z.array(ownershipEnum).max(3).optional(),
  preferredCourseIds: z.array(z.string().min(1).max(40)).max(10).optional(),
});

export const utmeSchema = z.object({
  examYear: z.number().int().min(1978).max(thisYear() + 1),
  regNumber: z
    .string()
    .trim()
    .max(20)
    .regex(/^[A-Za-z0-9]*$/, 'Registration numbers have only letters and digits')
    .nullable()
    .optional(),
  total: z.number().int().min(0).max(400).optional(),
  scores: z
    .array(z.object({ subjectCode: z.string().trim().toUpperCase(), score: z.number().int().min(0).max(100) }))
    .max(4),
});

export const sittingSchema = z.object({
  body: examBodyEnum,
  examYear: z.number().int().min(1980).max(thisYear() + 1),
  examSeries: z.enum(['MAY_JUNE', 'NOV_DEC']).nullable().optional(),
  status: z.enum(['RELEASED', 'AWAITING', 'WITHHELD']).default('RELEASED'),
  grades: z
    .array(z.object({ subjectCode: z.string().trim().toUpperCase(), grade: z.string().trim().toUpperCase() }))
    .max(12)
    .default([]),
});

export const postUtmeSchema = z.object({
  institutionId: z.string().min(1).max(40),
  sessionId: z.string().min(1).max(40).nullable().optional(),
  score: z.number().min(0).max(1000),
  maxScore: z.number().int().min(1).max(1000).default(100),
  screeningType: z.string().trim().max(80).nullable().optional(),
  notes: z.string().trim().max(500).nullable().optional(),
});

function serializeProfile(profile: LoadedProfile) {
  return {
    id: profile.id,
    consentAt: profile.consentAt,
    stateOfOrigin: profile.stateOfOrigin,
    preferredStates: profile.preferredStates,
    preferredTypes: profile.preferredTypes,
    preferredOwnership: profile.preferredOwnership,
    preferredCourseIds: profile.preferredCourseIds,
    updatedAt: profile.updatedAt,
    utme: profile.utme.map((result) => ({
      id: result.id,
      examYear: result.examYear,
      regNumber: result.regNumber,
      total: result.total,
      scores: result.scores.map((score) => ({ subjectCode: score.subjectCode, score: score.score })),
    })),
    sittings: profile.sittings.map((sitting) => ({
      id: sitting.id,
      body: sitting.body,
      examYear: sitting.examYear,
      examSeries: sitting.examSeries,
      status: sitting.status,
      grades: sitting.grades.map((grade) => ({ subjectCode: grade.subjectCode, grade: grade.grade })),
    })),
    postUtme: profile.postUtme.map((result) => ({
      id: result.id,
      institution: result.institution,
      session: result.session ? { id: result.session.id, name: result.session.name } : null,
      score: toNumber(result.score),
      maxScore: result.maxScore,
      screeningType: result.screeningType,
      notes: result.notes,
    })),
  };
}

export function completionOf(profile: LoadedProfile | null) {
  const steps = [
    { key: 'profile', label: 'Create your academic profile', done: Boolean(profile) },
    { key: 'utme', label: 'Add your UTME score and four subjects', done: Boolean(profile?.utme.some((result) => result.scores.length === 4)) },
    { key: 'olevel', label: "Add your WAEC, NECO or GCE grades", done: Boolean(profile?.sittings.some((sitting) => sitting.status === 'RELEASED' && sitting.grades.length >= 5)) },
    { key: 'courses', label: 'Choose the courses you are interested in', done: Boolean(profile && profile.preferredCourseIds.length > 0) },
    { key: 'places', label: 'Choose preferred states or institution types', done: Boolean(profile && (profile.preferredStates.length > 0 || profile.preferredTypes.length > 0 || profile.preferredOwnership.length > 0)) },
  ];
  const done = steps.filter((step) => step.done).length;
  return { percent: Math.round((done / steps.length) * 100), steps };
}

export async function getMyProfile(userId: string) {
  const profile = await loadProfile(userId);
  const preferredCourses = profile?.preferredCourseIds.length
    ? await prisma.admCourse.findMany({ where: { id: { in: profile.preferredCourseIds } }, select: { id: true, slug: true, name: true, field: true } })
    : [];
  return {
    profile: profile ? serializeProfile(profile) : null,
    preferredCourses,
    completion: completionOf(profile),
  };
}

async function requireProfile(userId: string) {
  const profile = await prisma.admProfile.findUnique({ where: { userId }, select: { id: true } });
  if (!profile) throw new AppError(409, 'Create your academic profile first (and agree to how we use your results).');
  return profile;
}

export async function saveProfile(userId: string, input: z.infer<typeof profileSchema>) {
  if (input.preferredCourseIds?.length) {
    const found = await prisma.admCourse.count({ where: { id: { in: input.preferredCourseIds } } });
    if (found !== new Set(input.preferredCourseIds).size) throw new AppError(400, 'One of the chosen courses was not found.');
  }
  const existing = await prisma.admProfile.findUnique({ where: { userId }, select: { id: true } });
  if (!existing && !input.consent) {
    throw new AppError(400, 'Please agree to how we store and use your results before creating your profile.', 'CONSENT_REQUIRED');
  }
  const data = {
    stateOfOrigin: input.stateOfOrigin,
    preferredStates: input.preferredStates,
    preferredTypes: input.preferredTypes,
    preferredOwnership: input.preferredOwnership,
    preferredCourseIds: input.preferredCourseIds ? Array.from(new Set(input.preferredCourseIds)) : undefined,
  };
  await prisma.admProfile.upsert({
    where: { userId },
    create: { userId, consentAt: new Date(), ...data },
    update: data,
  });
  return getMyProfile(userId);
}

async function validateSubjects(codes: string[], kind: 'utme' | 'olevel') {
  const subjects = await getSubjects();
  const allowed = new Set(subjects.filter((subject) => (kind === 'utme' ? subject.isUtme : subject.isOlevel)).map((subject) => subject.code));
  const unknown = codes.filter((code) => !allowed.has(code));
  if (unknown.length) {
    throw new AppError(400, `${unknown.join(', ')} ${unknown.length === 1 ? 'is not' : 'are not'} a ${kind === 'utme' ? 'UTME' : "WAEC/NECO"} subject on our list.`);
  }
  if (new Set(codes).size !== codes.length) throw new AppError(400, 'Each subject can only be entered once.');
}

export async function saveUtme(userId: string, input: z.infer<typeof utmeSchema>) {
  const profile = await requireProfile(userId);
  const codes = input.scores.map((score) => score.subjectCode);
  await validateSubjects(codes, 'utme');
  if (codes.length > 0 && !codes.includes('ENG')) {
    throw new AppError(400, 'Use of English is compulsory in the UTME. Add your English score.');
  }
  const sum = input.scores.reduce((total, score) => total + score.score, 0);
  let total: number;
  if (input.scores.length === 4) {
    if (input.total !== undefined && input.total !== sum) {
      throw new AppError(400, `Your four subject scores add up to ${sum}, not ${input.total}. Check the scores on your result slip.`);
    }
    total = sum;
  } else {
    if (input.total === undefined) throw new AppError(400, 'Enter your total UTME score, or all four subject scores.');
    if (sum > input.total) throw new AppError(400, 'The subject scores add up to more than the total.');
    total = input.total;
  }

  await prisma.$transaction(async (db) => {
    const result = await db.admUtmeResult.upsert({
      where: { profileId_examYear: { profileId: profile.id, examYear: input.examYear } },
      create: { profileId: profile.id, examYear: input.examYear, regNumber: input.regNumber ?? null, total },
      update: { regNumber: input.regNumber ?? null, total },
    });
    await db.admUtmeScore.deleteMany({ where: { resultId: result.id } });
    if (input.scores.length) {
      await db.admUtmeScore.createMany({
        data: input.scores.map((score) => ({ resultId: result.id, subjectCode: score.subjectCode, score: score.score })),
      });
    }
  });
  return getMyProfile(userId);
}

export async function deleteUtme(userId: string, id: string) {
  const profile = await requireProfile(userId);
  const { count } = await prisma.admUtmeResult.deleteMany({ where: { id, profileId: profile.id } });
  if (count === 0) throw new AppError(404, 'Result not found');
  return getMyProfile(userId);
}

async function validateSitting(input: z.infer<typeof sittingSchema>) {
  const codes = input.grades.map((grade) => grade.subjectCode);
  await validateSubjects(codes, 'olevel');
  const bad = input.grades.filter((grade) => !isValidGrade(input.body, grade.grade));
  if (bad.length) {
    throw new AppError(
      400,
      `${bad.map((grade) => `${grade.subjectCode} ${grade.grade}`).join(', ')}: not a ${input.body.replace('_', ' ')} grade.${input.body === 'NABTEB' ? ' NABTEB grades are A1, A2, A3, C4, C5, C6, P7, P8, F9.' : ' Grades are A1, B2, B3, C4, C5, C6, D7, E8, F9.'}`,
    );
  }
  if (input.status === 'RELEASED' && input.grades.length === 0) {
    throw new AppError(400, 'Add your subject grades, or mark the result as awaited.');
  }
}

export async function addSitting(userId: string, input: z.infer<typeof sittingSchema>) {
  const profile = await requireProfile(userId);
  await validateSitting(input);
  const count = await prisma.admOlevelSitting.count({ where: { profileId: profile.id } });
  if (count >= 6) throw new AppError(400, 'You can keep up to six sittings. Remove one first.');
  await prisma.admOlevelSitting.create({
    data: {
      profileId: profile.id,
      body: input.body,
      examYear: input.examYear,
      examSeries: input.examSeries ?? null,
      status: input.status,
      grades: { create: input.grades.map((grade) => ({ subjectCode: grade.subjectCode, grade: normaliseGrade(grade.grade) })) },
    },
  });
  return getMyProfile(userId);
}

export async function updateSitting(userId: string, id: string, input: z.infer<typeof sittingSchema>) {
  const profile = await requireProfile(userId);
  await validateSitting(input);
  await prisma.$transaction(async (db) => {
    const { count } = await db.admOlevelSitting.updateMany({
      where: { id, profileId: profile.id },
      data: { body: input.body, examYear: input.examYear, examSeries: input.examSeries ?? null, status: input.status },
    });
    if (count === 0) throw new AppError(404, 'Sitting not found');
    await db.admOlevelGrade.deleteMany({ where: { sittingId: id } });
    if (input.grades.length) {
      await db.admOlevelGrade.createMany({
        data: input.grades.map((grade) => ({ sittingId: id, subjectCode: grade.subjectCode, grade: normaliseGrade(grade.grade) })),
      });
    }
  });
  return getMyProfile(userId);
}

export async function deleteSitting(userId: string, id: string) {
  const profile = await requireProfile(userId);
  const { count } = await prisma.admOlevelSitting.deleteMany({ where: { id, profileId: profile.id } });
  if (count === 0) throw new AppError(404, 'Sitting not found');
  return getMyProfile(userId);
}

export async function addPostUtme(userId: string, input: z.infer<typeof postUtmeSchema>) {
  const profile = await requireProfile(userId);
  if (input.score > input.maxScore) throw new AppError(400, 'The score cannot be more than the maximum.');
  const institution = await prisma.admInstitution.findFirst({ where: { id: input.institutionId, status: AdmPublishStatus.PUBLISHED }, select: { id: true } });
  if (!institution) throw new AppError(404, 'Institution not found');
  if (input.sessionId) {
    const sessions = await getSessions();
    if (!sessions.some((session) => session.id === input.sessionId)) throw new AppError(400, 'Unknown academic session');
  }
  await prisma.admPostUtmeResult.create({
    data: {
      profileId: profile.id,
      institutionId: input.institutionId,
      sessionId: input.sessionId ?? null,
      score: input.score,
      maxScore: input.maxScore,
      screeningType: input.screeningType ?? null,
      notes: input.notes ?? null,
    },
  });
  return getMyProfile(userId);
}

export async function deletePostUtme(userId: string, id: string) {
  const profile = await requireProfile(userId);
  const { count } = await prisma.admPostUtmeResult.deleteMany({ where: { id, profileId: profile.id } });
  if (count === 0) throw new AppError(404, 'Result not found');
  return getMyProfile(userId);
}

// ---------------------------------------------------------------------------
// Saved institutions, courses and shortlist
// ---------------------------------------------------------------------------

export async function getSaved(userId: string) {
  const [institutions, courses, shortlist] = await Promise.all([
    prisma.admSavedInstitution.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      include: {
        institution: {
          select: { id: true, slug: true, name: true, shortName: true, state: true, city: true, type: true, ownership: true, logoUrl: true, isDemo: true, status: true, verification: true },
        },
      },
    }),
    prisma.admSavedCourse.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      include: { course: { select: { id: true, slug: true, name: true, field: true } } },
    }),
    prisma.admShortlist.findMany({
      where: { userId },
      orderBy: [{ rank: { sort: 'asc', nulls: 'last' } }, { createdAt: 'asc' }],
      include: {
        offering: {
          select: {
            id: true,
            institution: { select: { id: true, slug: true, name: true, shortName: true, state: true, isDemo: true } },
            course: { select: { id: true, slug: true, name: true } },
          },
        },
      },
    }),
  ]);
  return {
    institutions: institutions.map((entry) => ({ id: entry.id, notify: entry.notify, savedAt: entry.createdAt, institution: entry.institution })),
    courses: courses.map((entry) => ({ id: entry.id, savedAt: entry.createdAt, course: entry.course })),
    shortlist: shortlist.map((entry) => ({ id: entry.id, rank: entry.rank, note: entry.note, offering: entry.offering })),
  };
}

export async function saveInstitution(userId: string, institutionId: string, notify = true) {
  const institution = await prisma.admInstitution.findFirst({ where: { id: institutionId, status: AdmPublishStatus.PUBLISHED }, select: { id: true } });
  if (!institution) throw new AppError(404, 'Institution not found');
  const count = await prisma.admSavedInstitution.count({ where: { userId } });
  const existing = await prisma.admSavedInstitution.findUnique({ where: { userId_institutionId: { userId, institutionId } } });
  if (!existing && count >= 50) throw new AppError(400, 'You can save up to 50 institutions.');
  await prisma.admSavedInstitution.upsert({
    where: { userId_institutionId: { userId, institutionId } },
    create: { userId, institutionId, notify },
    update: { notify },
  });
  return getSaved(userId);
}

export async function unsaveInstitution(userId: string, institutionId: string) {
  await prisma.admSavedInstitution.deleteMany({ where: { userId, institutionId } });
  return getSaved(userId);
}

export async function saveCourse(userId: string, courseId: string) {
  const course = await prisma.admCourse.findUnique({ where: { id: courseId }, select: { id: true } });
  if (!course) throw new AppError(404, 'Course not found');
  await prisma.admSavedCourse.upsert({ where: { userId_courseId: { userId, courseId } }, create: { userId, courseId }, update: {} });
  return getSaved(userId);
}

export async function unsaveCourse(userId: string, courseId: string) {
  await prisma.admSavedCourse.deleteMany({ where: { userId, courseId } });
  return getSaved(userId);
}

export async function shortlistOffering(userId: string, offeringId: string, input: { rank?: number | null; note?: string | null }) {
  const offering = await prisma.admOffering.findFirst({
    where: { id: offeringId, status: AdmPublishStatus.PUBLISHED, institution: { status: AdmPublishStatus.PUBLISHED } },
    select: { id: true },
  });
  if (!offering) throw new AppError(404, 'Course not found');
  const existing = await prisma.admShortlist.findUnique({ where: { userId_offeringId: { userId, offeringId } } });
  if (!existing && (await prisma.admShortlist.count({ where: { userId } })) >= 30) {
    throw new AppError(400, 'Your shortlist can hold up to 30 courses.');
  }
  await prisma.admShortlist.upsert({
    where: { userId_offeringId: { userId, offeringId } },
    create: { userId, offeringId, rank: input.rank ?? null, note: input.note ?? null },
    update: { rank: input.rank ?? null, note: input.note ?? null },
  });
  return getSaved(userId);
}

export async function unshortlistOffering(userId: string, offeringId: string) {
  await prisma.admShortlist.deleteMany({ where: { userId, offeringId } });
  return getSaved(userId);
}

// ---------------------------------------------------------------------------
// Dashboard
// ---------------------------------------------------------------------------

export async function getDashboard(userId: string) {
  const now = new Date();
  const [profile, latestRec, savedIds, eligibility, conversations, bookings, unread] = await Promise.all([
    loadProfile(userId),
    prisma.admRecommendationReport.findFirst({ where: { userId }, orderBy: { createdAt: 'desc' } }),
    prisma.admSavedInstitution.findMany({ where: { userId }, select: { institutionId: true } }),
    prisma.admEligibilityReport.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      take: 3,
      include: { offering: { select: { institution: { select: { name: true, slug: true } }, course: { select: { name: true } } } } },
    }),
    prisma.admConversation.findMany({ where: { userId }, orderBy: { updatedAt: 'desc' }, take: 3, select: { id: true, title: true, updatedAt: true } }),
    prisma.admBooking.findMany({
      where: { userId, status: AdmBookingStatus.CONFIRMED, endsAt: { gt: now } },
      orderBy: { startsAt: 'asc' },
      take: 3,
      include: { consultant: { select: { displayName: true } }, category: { select: { name: true } } },
    }),
    prisma.notification.count({ where: { userId, read: false, link: { startsWith: '/admissions' } } }),
  ]);

  const deadlines = savedIds.length
    ? await prisma.admAnnouncement.findMany({
        where: {
          status: AdmPublishStatus.PUBLISHED,
          institutionId: { in: savedIds.map((entry) => entry.institutionId) },
          OR: [{ deadline: { gte: now } }, { eventDate: { gte: now } }],
        },
        orderBy: [{ deadline: { sort: 'asc', nulls: 'last' } }, { eventDate: 'asc' }],
        take: 5,
        include: { institution: { select: { name: true, slug: true } } },
      })
    : [];

  const summary = latestRec?.summary as { tierCounts?: Record<string, number>; session?: { name: string } } | undefined;
  const items = latestRec?.items as { tiers?: Record<string, Array<Record<string, unknown>>> } | undefined;
  const top = items?.tiers
    ? [...(items.tiers.COMPETITIVE ?? []), ...(items.tiers.REACH ?? []), ...(items.tiers.ALTERNATIVE ?? [])].slice(0, 3)
    : [];

  return {
    completion: completionOf(profile),
    hasProfile: Boolean(profile),
    latestAnalysis: latestRec
      ? { id: latestRec.id, createdAt: latestRec.createdAt, tierCounts: summary?.tierCounts ?? null, session: summary?.session?.name ?? null, top }
      : null,
    savedInstitutions: savedIds.length,
    deadlines: deadlines.map((entry) => ({
      id: entry.id,
      kind: entry.kind,
      title: entry.title,
      deadline: entry.deadline,
      eventDate: entry.eventDate,
      institution: entry.institution,
      verification: entry.verification,
    })),
    recentEligibility: eligibility.map((entry) => ({
      id: entry.id,
      outcome: entry.outcome,
      createdAt: entry.createdAt,
      institution: entry.offering.institution,
      course: entry.offering.course,
    })),
    recentConversations: conversations,
    upcomingConsultations: bookings.map((booking) => ({
      id: booking.id,
      startsAt: booking.startsAt,
      consultant: booking.consultant.displayName,
      category: booking.category.name,
    })),
    unreadNotifications: unread,
  };
}

export async function listMyNotifications(userId: string) {
  return prisma.notification.findMany({
    where: { userId, link: { startsWith: '/admissions' } },
    orderBy: { createdAt: 'desc' },
    take: 50,
    select: { id: true, title: true, body: true, read: true, link: true, createdAt: true },
  });
}

// ---------------------------------------------------------------------------
// Data rights (NDPA): a copy of everything, and deleting it
// ---------------------------------------------------------------------------

export async function exportMyData(userId: string) {
  const [profile, saved, eligibility, recommendations, conversations, bookings, tickets] = await Promise.all([
    prisma.admProfile.findUnique({ where: { userId }, include: profileInclude }),
    getSaved(userId),
    prisma.admEligibilityReport.findMany({ where: { userId } }),
    prisma.admRecommendationReport.findMany({ where: { userId } }),
    prisma.admConversation.findMany({ where: { userId }, include: { messages: { select: { role: true, content: true, createdAt: true } } } }),
    prisma.admBooking.findMany({ where: { userId }, include: { payments: true, review: true } }),
    prisma.admTicket.findMany({ where: { userId } }),
  ]);
  return {
    exportedAt: new Date(),
    profile: profile ? serializeProfile(profile) : null,
    saved,
    eligibilityReports: eligibility,
    recommendationReports: recommendations,
    conversations,
    consultations: bookings,
    supportRequests: tickets,
  };
}

/**
 * Deletes the learner's academic profile, reports, saved items and AI
 * conversations. Consultation bookings and payments are kept: they are
 * financial records shared with the consultant.
 */
export async function deleteMyData(userId: string) {
  const deleted = await prisma.$transaction([
    prisma.admProfile.deleteMany({ where: { userId } }),
    prisma.admEligibilityReport.deleteMany({ where: { userId } }),
    prisma.admRecommendationReport.deleteMany({ where: { userId } }),
    prisma.admConversation.deleteMany({ where: { userId } }),
    prisma.admSavedInstitution.deleteMany({ where: { userId } }),
    prisma.admSavedCourse.deleteMany({ where: { userId } }),
    prisma.admShortlist.deleteMany({ where: { userId } }),
  ] satisfies Prisma.PrismaPromise<unknown>[]);
  return { deleted: deleted.reduce((sum, result) => sum + result.count, 0) };
}
