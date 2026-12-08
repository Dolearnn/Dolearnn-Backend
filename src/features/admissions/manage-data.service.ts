import {
  AdmPublishStatus,
  AdmSourceType,
  AdmVerification,
  Prisma,
} from '@prisma/client';
import { z } from 'zod';
import { AppError } from '../../lib/http';
import { prisma } from '../../lib/prisma';
import { createNotifications } from '../notifications/notification.service';
import { computeAggregate, validateFormula } from './engine/aggregate';
import {
  announcementKindEnum,
  cutoffKindEnum,
  examBodyEnum,
  factKindEnum,
  formulaComponentSchema,
  institutionTypeEnum,
  olevelRulesSchema,
  ownershipEnum,
  publishStatusEnum,
  roundingSchema,
  scoreTypeEnum,
  sourceTypeEnum,
  utmeRulesSchema,
  verificationEnum,
} from './schemas';
import {
  NIGERIAN_STATES,
  clearReferenceCache,
  effectiveVerification,
  getSubjects,
  optionalText,
  optionalUrl,
  paginate,
  slugify,
  sourceSelect,
  toNumber,
} from './shared';

/*
 * Admin data management: institutions, courses, requirements, cut-offs,
 * formulas, facts, announcements, sources and the verification workflow.
 *
 * Integrity rules:
 * - Requirements, cut-offs and formulas must cite a source.
 * - Editing a verified record sends it back to UNVERIFIED (with a history
 *   entry), so nothing changed after checking keeps a "verified" badge.
 * - Only the verify action can mark a record VERIFIED or OFFICIAL, and only
 *   with a source; OFFICIAL needs an official source.
 */

const DAY = 24 * 60 * 60 * 1000;
const OFFICIAL_SOURCES: AdmSourceType[] = [
  AdmSourceType.OFFICIAL_WEBSITE,
  AdmSourceType.OFFICIAL_BROCHURE,
  AdmSourceType.JAMB,
  AdmSourceType.OFFICIAL_ANNOUNCEMENT,
];

export const ENTITY_TYPES = ['INSTITUTION', 'OFFERING', 'REQUIREMENT', 'CUTOFF', 'FORMULA', 'FACT', 'ANNOUNCEMENT'] as const;
export type EntityType = (typeof ENTITY_TYPES)[number];

type VerifiableRow = {
  id: string;
  verification: AdmVerification;
  sourceId: string | null;
  reviewDueAt: Date | null;
};
type Delegate = {
  findUnique(args: { where: { id: string } }): Promise<VerifiableRow | null>;
  update(args: { where: { id: string }; data: Record<string, unknown> }): Promise<unknown>;
};

function delegateFor(db: Prisma.TransactionClient | typeof prisma, entityType: EntityType): Delegate {
  const delegates = {
    INSTITUTION: db.admInstitution,
    OFFERING: db.admOffering,
    REQUIREMENT: db.admRequirement,
    CUTOFF: db.admCutoff,
    FORMULA: db.admFormula,
    FACT: db.admFact,
    ANNOUNCEMENT: db.admAnnouncement,
  };
  return delegates[entityType] as unknown as Delegate;
}

const TRUSTED: AdmVerification[] = [AdmVerification.VERIFIED, AdmVerification.OFFICIAL];

/**
 * The verification part of an edit: a trusted record goes back to UNVERIFIED
 * and the change is written to its history.
 */
async function reverify(
  db: Prisma.TransactionClient,
  entityType: EntityType,
  current: { id: string; verification: AdmVerification },
  actorId: string,
) {
  if (!TRUSTED.includes(current.verification)) return {};
  await db.admVerificationEvent.create({
    data: {
      entityType,
      entityId: current.id,
      fromStatus: current.verification,
      toStatus: AdmVerification.UNVERIFIED,
      note: 'Edited after verification; needs checking again.',
      actorId,
    },
  });
  return { verification: AdmVerification.UNVERIFIED, verificationNote: 'Edited after verification; needs checking again.' };
}

async function assertSource(sourceId: string | null | undefined, required: boolean) {
  if (!sourceId) {
    if (required) throw new AppError(400, 'Choose the source this information comes from.');
    return;
  }
  const source = await prisma.admDataSource.findUnique({ where: { id: sourceId }, select: { id: true } });
  if (!source) throw new AppError(400, 'Source not found');
}

async function uniqueSlug(base: string, exists: (slug: string) => Promise<boolean>) {
  const root = slugify(base) || 'item';
  for (let index = 0; index < 50; index += 1) {
    const candidate = index === 0 ? root : `${root}-${index + 1}`;
    if (!(await exists(candidate))) return candidate;
  }
  throw new AppError(409, 'Could not make a unique web address for this name.');
}

function prismaConflict(error: unknown, message: string): never {
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') throw new AppError(409, message);
  throw error;
}

// ---------------------------------------------------------------------------
// Sources
// ---------------------------------------------------------------------------

export const sourceSchema = z.object({
  title: z.string().trim().min(3).max(200),
  url: optionalUrl,
  sourceType: sourceTypeEnum,
  publisher: optionalText(120),
  accessedAt: z.coerce.date(),
  notes: optionalText(1000),
});

export async function listSources(query: { q?: string; page: number; pageSize: number }) {
  const where: Prisma.AdmDataSourceWhereInput = query.q
    ? { OR: [{ title: { contains: query.q, mode: 'insensitive' } }, { url: { contains: query.q, mode: 'insensitive' } }, { publisher: { contains: query.q, mode: 'insensitive' } }] }
    : {};
  const [total, items] = await Promise.all([
    prisma.admDataSource.count({ where }),
    prisma.admDataSource.findMany({ where, orderBy: { createdAt: 'desc' }, ...paginate(query.page, query.pageSize) }),
  ]);
  return { total, items };
}

export async function createSource(actorId: string, input: z.infer<typeof sourceSchema>) {
  if (input.accessedAt.getTime() > Date.now() + DAY) throw new AppError(400, 'The date you looked at the source cannot be in the future.');
  return prisma.admDataSource.create({ data: { ...input, url: input.url ?? null, publisher: input.publisher ?? null, notes: input.notes ?? null, createdById: actorId } });
}

export async function updateSource(id: string, input: z.infer<typeof sourceSchema>) {
  return prisma.admDataSource.update({ where: { id }, data: { ...input, url: input.url ?? null, publisher: input.publisher ?? null, notes: input.notes ?? null } });
}

// ---------------------------------------------------------------------------
// Sessions and subjects
// ---------------------------------------------------------------------------

export async function createSession(startYear: number) {
  if (startYear < 2000 || startYear > new Date().getFullYear() + 3) throw new AppError(400, 'Choose a realistic session year.');
  const session = await prisma.admAcademicSession
    .create({ data: { name: `${startYear}/${startYear + 1}`, startYear } })
    .catch((error) => prismaConflict(error, 'That session already exists.'));
  clearReferenceCache();
  return session;
}

export async function setCurrentSession(id: string) {
  await prisma.$transaction([
    prisma.admAcademicSession.updateMany({ where: { isCurrent: true }, data: { isCurrent: false } }),
    prisma.admAcademicSession.update({ where: { id }, data: { isCurrent: true } }),
  ]);
  clearReferenceCache();
  return prisma.admAcademicSession.findMany({ orderBy: { startYear: 'desc' } });
}

export const subjectSchema = z.object({
  code: z.string().trim().toUpperCase().regex(/^[A-Z]{2,6}$/, 'Use a short code of 2 to 6 letters'),
  name: z.string().trim().min(2).max(80),
  aliases: z.array(z.string().trim().min(2).max(80)).max(10).default([]),
  isUtme: z.boolean().default(true),
  isOlevel: z.boolean().default(true),
  sortOrder: z.number().int().min(0).max(1000).default(0),
});

export async function upsertSubject(input: z.infer<typeof subjectSchema>) {
  const { code, ...data } = input;
  const subject = await prisma.admSubject.upsert({ where: { code }, create: input, update: data });
  clearReferenceCache();
  return subject;
}

// ---------------------------------------------------------------------------
// Institutions, faculties, departments
// ---------------------------------------------------------------------------

export const institutionSchema = z.object({
  name: z.string().trim().min(3).max(200),
  shortName: optionalText(30),
  slug: z.string().trim().regex(/^[a-z0-9-]{3,120}$/, 'Use lowercase letters, numbers and dashes').optional(),
  type: institutionTypeEnum,
  ownership: ownershipEnum,
  state: z.enum(NIGERIAN_STATES),
  city: optionalText(80),
  description: optionalText(4000),
  website: optionalUrl,
  admissionPortal: optionalUrl,
  email: z.preprocess((value) => (value === '' ? null : value), z.string().trim().email().max(200).nullable().optional()),
  phone: optionalText(40),
  address: optionalText(300),
  logoUrl: optionalUrl,
  coverUrl: optionalUrl,
  yearFounded: z.number().int().min(1900).max(new Date().getFullYear()).nullable().optional(),
  isDemo: z.boolean().default(false),
  sourceId: z.string().max(40).nullable().optional(),
});

function institutionData(input: z.infer<typeof institutionSchema>) {
  return {
    name: input.name,
    shortName: input.shortName ?? null,
    type: input.type,
    ownership: input.ownership,
    state: input.state,
    city: input.city ?? null,
    description: input.description ?? null,
    website: input.website ?? null,
    admissionPortal: input.admissionPortal ?? null,
    email: input.email ?? null,
    phone: input.phone ?? null,
    address: input.address ?? null,
    logoUrl: input.logoUrl ?? null,
    coverUrl: input.coverUrl ?? null,
    yearFounded: input.yearFounded ?? null,
    isDemo: input.isDemo,
    sourceId: input.sourceId ?? null,
  };
}

export async function listInstitutionsForAdmin(query: { q?: string; status?: string; verification?: string; page: number; pageSize: number }) {
  const where: Prisma.AdmInstitutionWhereInput = {
    ...(query.status ? { status: query.status as AdmPublishStatus } : {}),
    ...(query.verification ? { verification: query.verification as AdmVerification } : {}),
    ...(query.q
      ? { OR: [{ name: { contains: query.q, mode: 'insensitive' } }, { shortName: { contains: query.q, mode: 'insensitive' } }, { state: { contains: query.q, mode: 'insensitive' } }] }
      : {}),
  };
  const [total, rows] = await Promise.all([
    prisma.admInstitution.count({ where }),
    prisma.admInstitution.findMany({
      where,
      orderBy: { name: 'asc' },
      ...paginate(query.page, query.pageSize),
      include: { _count: { select: { offerings: true, cutoffs: true, formulas: true, faculties: true } } },
    }),
  ]);
  return {
    total,
    items: rows.map(({ _count, ...row }) => ({ ...row, effectiveVerification: effectiveVerification(row), counts: _count })),
  };
}

export async function getInstitutionForAdmin(id: string) {
  const institution = await prisma.admInstitution.findUnique({
    where: { id },
    include: {
      source: true,
      faculties: { orderBy: { name: 'asc' }, include: { departments: { orderBy: { name: 'asc' } } } },
      departments: { where: { facultyId: null }, orderBy: { name: 'asc' } },
      offerings: {
        orderBy: { course: { name: 'asc' } },
        include: {
          course: { select: { id: true, slug: true, name: true, field: true } },
          faculty: { select: { id: true, name: true } },
          department: { select: { id: true, name: true } },
          requirements: { select: { id: true, verification: true, reviewDueAt: true, session: { select: { id: true, name: true, startYear: true } } }, orderBy: { session: { startYear: 'desc' } } },
          _count: { select: { cutoffs: true } },
        },
      },
      formulas: { include: { session: true, source: sourceSelect }, orderBy: { session: { startYear: 'desc' } } },
      facts: { include: { session: true, source: sourceSelect }, orderBy: [{ kind: 'asc' }, { sortOrder: 'asc' }] },
      announcements: { include: { session: true, source: sourceSelect }, orderBy: { createdAt: 'desc' }, take: 50 },
    },
  });
  if (!institution) throw new AppError(404, 'Institution not found');
  return {
    ...institution,
    effectiveVerification: effectiveVerification(institution),
    offerings: institution.offerings.map((offering) => ({
      ...offering,
      effectiveVerification: effectiveVerification(offering),
      requirements: offering.requirements.map((requirement) => ({ ...requirement, effectiveVerification: effectiveVerification(requirement) })),
    })),
    formulas: institution.formulas.map((formula) => ({ ...formula, maxScore: toNumber(formula.maxScore), effectiveVerification: effectiveVerification(formula) })),
    facts: institution.facts.map((fact) => ({ ...fact, effectiveVerification: effectiveVerification(fact) })),
    announcements: institution.announcements.map((entry) => ({ ...entry, effectiveVerification: effectiveVerification(entry) })),
  };
}

export async function createInstitution(input: z.infer<typeof institutionSchema>) {
  await assertSource(input.sourceId, false);
  const slug = input.slug ?? (await uniqueSlug(input.shortName ? `${input.shortName} ${input.state}` : input.name, async (candidate) => Boolean(await prisma.admInstitution.findUnique({ where: { slug: candidate }, select: { id: true } }))));
  return prisma.admInstitution
    .create({ data: { ...institutionData(input), slug, collectedAt: new Date() } })
    .catch((error) => prismaConflict(error, 'An institution with that web address already exists.'));
}

export async function updateInstitution(actorId: string, id: string, input: z.infer<typeof institutionSchema>) {
  await assertSource(input.sourceId, false);
  return prisma.$transaction(async (db) => {
    const current = await db.admInstitution.findUnique({ where: { id } });
    if (!current) throw new AppError(404, 'Institution not found');
    return db.admInstitution.update({
      where: { id },
      data: { ...institutionData(input), ...(input.slug ? { slug: input.slug } : {}), ...(await reverify(db, 'INSTITUTION', current, actorId)) },
    });
  }).catch((error) => prismaConflict(error, 'An institution with that web address already exists.'));
}

export async function setInstitutionStatus(id: string, status: z.infer<typeof publishStatusEnum>) {
  return prisma.admInstitution.update({ where: { id }, data: { status } });
}

export async function deleteInstitution(id: string) {
  const institution = await prisma.admInstitution.findUnique({ where: { id }, select: { status: true, name: true } });
  if (!institution) throw new AppError(404, 'Institution not found');
  if (institution.status === AdmPublishStatus.PUBLISHED) throw new AppError(409, 'Archive the institution before deleting it.');
  const [bookings, reports] = await Promise.all([
    prisma.admPostUtmeResult.count({ where: { institutionId: id } }),
    prisma.admEligibilityReport.count({ where: { offering: { institutionId: id } } }),
  ]);
  if (bookings + reports > 0) throw new AppError(409, 'Learners have results or reports linked to this institution. Keep it archived instead.');
  await prisma.admInstitution.delete({ where: { id } });
  return { deleted: institution.name };
}

export const facultySchema = z.object({ name: z.string().trim().min(2).max(160), description: optionalText(1000) });
export const departmentSchema = z.object({ name: z.string().trim().min(2).max(160), facultyId: z.string().max(40).nullable().optional() });

export async function createFaculty(institutionId: string, input: z.infer<typeof facultySchema>) {
  return prisma.admFaculty
    .create({ data: { institutionId, name: input.name, slug: slugify(input.name), description: input.description ?? null } })
    .catch((error) => prismaConflict(error, 'This institution already has a faculty with that name.'));
}

export async function updateFaculty(id: string, input: z.infer<typeof facultySchema>) {
  return prisma.admFaculty
    .update({ where: { id }, data: { name: input.name, slug: slugify(input.name), description: input.description ?? null } })
    .catch((error) => prismaConflict(error, 'This institution already has a faculty with that name.'));
}

export async function deleteFaculty(id: string) {
  await prisma.admFaculty.delete({ where: { id } });
  return { deleted: true };
}

async function checkFaculty(institutionId: string, facultyId: string | null | undefined) {
  if (!facultyId) return;
  const faculty = await prisma.admFaculty.findFirst({ where: { id: facultyId, institutionId }, select: { id: true } });
  if (!faculty) throw new AppError(400, 'That faculty belongs to a different institution.');
}

export async function createDepartment(institutionId: string, input: z.infer<typeof departmentSchema>) {
  await checkFaculty(institutionId, input.facultyId);
  return prisma.admDepartment
    .create({ data: { institutionId, facultyId: input.facultyId ?? null, name: input.name, slug: slugify(input.name) } })
    .catch((error) => prismaConflict(error, 'This institution already has a department with that name.'));
}

export async function updateDepartment(id: string, input: z.infer<typeof departmentSchema>) {
  const department = await prisma.admDepartment.findUnique({ where: { id }, select: { institutionId: true } });
  if (!department) throw new AppError(404, 'Department not found');
  await checkFaculty(department.institutionId, input.facultyId);
  return prisma.admDepartment
    .update({ where: { id }, data: { facultyId: input.facultyId ?? null, name: input.name, slug: slugify(input.name) } })
    .catch((error) => prismaConflict(error, 'This institution already has a department with that name.'));
}

export async function deleteDepartment(id: string) {
  await prisma.admDepartment.delete({ where: { id } });
  return { deleted: true };
}

// ---------------------------------------------------------------------------
// Courses and offerings
// ---------------------------------------------------------------------------

export const courseSchema = z.object({
  name: z.string().trim().min(2).max(160),
  slug: z.string().trim().regex(/^[a-z0-9-]{2,120}$/).optional(),
  field: z.string().trim().min(2).max(80),
  description: optionalText(4000),
  degree: optionalText(40),
  durationYears: z.number().int().min(1).max(8).nullable().optional(),
  careers: z.array(z.string().trim().min(2).max(80)).max(20).default([]),
  aliases: z.array(z.string().trim().min(2).max(80)).max(20).default([]),
});

export async function listCoursesForAdmin(query: { q?: string; field?: string; page: number; pageSize: number }) {
  const where: Prisma.AdmCourseWhereInput = {
    ...(query.field ? { field: query.field } : {}),
    ...(query.q ? { OR: [{ name: { contains: query.q, mode: 'insensitive' } }, { aliases: { has: query.q } }] } : {}),
  };
  const [total, items] = await Promise.all([
    prisma.admCourse.count({ where }),
    prisma.admCourse.findMany({ where, orderBy: { name: 'asc' }, ...paginate(query.page, query.pageSize), include: { _count: { select: { offerings: true } } } }),
  ]);
  return { total, items };
}

export async function createCourse(input: z.infer<typeof courseSchema>) {
  const slug = input.slug ?? (await uniqueSlug(input.name, async (candidate) => Boolean(await prisma.admCourse.findUnique({ where: { slug: candidate }, select: { id: true } }))));
  const { slug: _ignored, ...data } = input;
  return prisma.admCourse
    .create({ data: { ...data, slug, description: data.description ?? null, degree: data.degree ?? null, durationYears: data.durationYears ?? null } })
    .catch((error) => prismaConflict(error, 'A course with that web address already exists.'));
}

export async function updateCourse(id: string, input: z.infer<typeof courseSchema>) {
  const { slug, ...data } = input;
  return prisma.admCourse
    .update({ where: { id }, data: { ...data, ...(slug ? { slug } : {}), description: data.description ?? null, degree: data.degree ?? null, durationYears: data.durationYears ?? null } })
    .catch((error) => prismaConflict(error, 'A course with that web address already exists.'));
}

export async function deleteCourse(id: string) {
  const offerings = await prisma.admOffering.count({ where: { courseId: id } });
  if (offerings > 0) throw new AppError(409, 'Remove this course from every institution first.');
  await prisma.admCourse.delete({ where: { id } });
  return { deleted: true };
}

export const offeringSchema = z.object({
  institutionId: z.string().min(1).max(40),
  courseId: z.string().min(1).max(40),
  facultyId: z.string().max(40).nullable().optional(),
  departmentId: z.string().max(40).nullable().optional(),
  degree: optionalText(40),
  durationYears: z.number().int().min(1).max(8).nullable().optional(),
  description: optionalText(4000),
  status: publishStatusEnum.default('PUBLISHED'),
  sourceId: z.string().max(40).nullable().optional(),
});

async function checkOfferingRefs(input: z.infer<typeof offeringSchema>) {
  await assertSource(input.sourceId, false);
  await checkFaculty(input.institutionId, input.facultyId);
  if (input.departmentId) {
    const department = await prisma.admDepartment.findFirst({ where: { id: input.departmentId, institutionId: input.institutionId }, select: { id: true } });
    if (!department) throw new AppError(400, 'That department belongs to a different institution.');
  }
}

function offeringData(input: z.infer<typeof offeringSchema>) {
  return {
    facultyId: input.facultyId ?? null,
    departmentId: input.departmentId ?? null,
    degree: input.degree ?? null,
    durationYears: input.durationYears ?? null,
    description: input.description ?? null,
    status: input.status,
    sourceId: input.sourceId ?? null,
  };
}

export async function createOffering(input: z.infer<typeof offeringSchema>) {
  await checkOfferingRefs(input);
  return prisma.admOffering
    .create({ data: { institutionId: input.institutionId, courseId: input.courseId, ...offeringData(input), collectedAt: new Date() } })
    .catch((error) => prismaConflict(error, 'This institution already offers that course.'));
}

export async function updateOffering(actorId: string, id: string, input: z.infer<typeof offeringSchema>) {
  await checkOfferingRefs(input);
  return prisma.$transaction(async (db) => {
    const current = await db.admOffering.findUnique({ where: { id } });
    if (!current) throw new AppError(404, 'Course offering not found');
    if (current.institutionId !== input.institutionId || current.courseId !== input.courseId) {
      throw new AppError(400, 'Institution and course cannot be changed. Add a new offering instead.');
    }
    return db.admOffering.update({ where: { id }, data: { ...offeringData(input), ...(await reverify(db, 'OFFERING', current, actorId)) } });
  });
}

export async function deleteOffering(id: string) {
  const reports = await prisma.admEligibilityReport.count({ where: { offeringId: id } });
  if (reports > 0) throw new AppError(409, 'Learners have saved reports for this course. Archive it instead.');
  await prisma.admOffering.delete({ where: { id } });
  return { deleted: true };
}

// ---------------------------------------------------------------------------
// Requirements
// ---------------------------------------------------------------------------

export const requirementSchema = z
  .object({
    offeringId: z.string().min(1).max(40),
    sessionId: z.string().min(1).max(40),
    minUtmeScore: z.number().int().min(0).max(400).nullable().optional(),
    utmeRules: utmeRulesSchema,
    olevelRules: olevelRulesSchema,
    olevelMinCredits: z.number().int().min(0).max(9).default(5),
    olevelMaxSittings: z.number().int().min(1).max(3).default(2),
    acceptedBodies: z.array(examBodyEnum).min(1).default(['WAEC', 'NECO', 'NABTEB', 'WAEC_GCE', 'NECO_GCE']),
    postUtmeRequired: z.boolean().default(false),
    postUtmeMinScore: z.number().min(0).max(1000).nullable().optional(),
    postUtmeMaxScore: z.number().int().min(1).max(1000).nullable().optional(),
    directEntry: optionalText(2000),
    otherConditions: z.array(z.string().trim().min(3).max(300)).max(15).default([]),
    notes: optionalText(2000),
    sourceId: z.string().min(1, 'Choose the source this requirement comes from').max(40),
  })
  .refine((value) => value.postUtmeMinScore == null || value.postUtmeMaxScore == null || value.postUtmeMinScore <= value.postUtmeMaxScore, {
    message: 'The Post-UTME pass mark cannot be above the maximum score.',
    path: ['postUtmeMinScore'],
  });

async function checkRuleSubjects(utme: z.infer<typeof utmeRulesSchema>, olevel: z.infer<typeof olevelRulesSchema>) {
  const subjects = await getSubjects();
  const utmeCodes = new Set(subjects.filter((subject) => subject.isUtme).map((subject) => subject.code));
  const olevelCodes = new Set(subjects.filter((subject) => subject.isOlevel).map((subject) => subject.code));
  const badUtme = utme.flatMap((rule) => rule.from).filter((code) => !utmeCodes.has(code));
  const badOlevel = olevel.flatMap((rule) => rule.from).filter((code) => !olevelCodes.has(code));
  if (badUtme.length) throw new AppError(400, `Not UTME subjects: ${Array.from(new Set(badUtme)).join(', ')}`);
  if (badOlevel.length) throw new AppError(400, `Not O'Level subjects: ${Array.from(new Set(badOlevel)).join(', ')}`);
  const utmePlaces = utme.reduce((sum, rule) => sum + rule.pick, 0);
  if (utmePlaces > 4) throw new AppError(400, 'UTME rules ask for more than four subjects.');
  for (const rule of [...utme, ...olevel]) {
    if (rule.pick > rule.from.length) throw new AppError(400, `A rule asks for ${rule.pick} subjects from a list of ${rule.from.length}.`);
  }
}

export async function upsertRequirement(actorId: string, input: z.infer<typeof requirementSchema>) {
  await assertSource(input.sourceId, true);
  await checkRuleSubjects(input.utmeRules, input.olevelRules);
  const data = {
    minUtmeScore: input.minUtmeScore ?? null,
    utmeRules: input.utmeRules as unknown as Prisma.InputJsonValue,
    olevelRules: input.olevelRules as unknown as Prisma.InputJsonValue,
    olevelMinCredits: input.olevelMinCredits,
    olevelMaxSittings: input.olevelMaxSittings,
    acceptedBodies: input.acceptedBodies,
    postUtmeRequired: input.postUtmeRequired,
    postUtmeMinScore: input.postUtmeMinScore ?? null,
    postUtmeMaxScore: input.postUtmeMaxScore ?? null,
    directEntry: input.directEntry ?? null,
    otherConditions: input.otherConditions,
    notes: input.notes ?? null,
    sourceId: input.sourceId,
  };
  return prisma.$transaction(async (db) => {
    const current = await db.admRequirement.findUnique({ where: { offeringId_sessionId: { offeringId: input.offeringId, sessionId: input.sessionId } } });
    if (current) {
      return db.admRequirement.update({ where: { id: current.id }, data: { ...data, ...(await reverify(db, 'REQUIREMENT', current, actorId)) } });
    }
    return db.admRequirement.create({ data: { offeringId: input.offeringId, sessionId: input.sessionId, ...data, collectedAt: new Date() } });
  });
}

export async function getRequirementsForOffering(offeringId: string) {
  const rows = await prisma.admRequirement.findMany({
    where: { offeringId },
    include: { session: true, source: true },
    orderBy: { session: { startYear: 'desc' } },
  });
  return rows.map((row) => ({ ...row, postUtmeMinScore: toNumber(row.postUtmeMinScore), effectiveVerification: effectiveVerification(row) }));
}

/** Starts a new session's requirement from an earlier one, marked unverified. */
export async function copyRequirement(actorId: string, requirementId: string, toSessionId: string) {
  const source = await prisma.admRequirement.findUnique({ where: { id: requirementId }, include: { session: true } });
  if (!source) throw new AppError(404, 'Requirement not found');
  const exists = await prisma.admRequirement.findUnique({ where: { offeringId_sessionId: { offeringId: source.offeringId, sessionId: toSessionId } } });
  if (exists) throw new AppError(409, 'That session already has a requirement for this course.');
  const { id: _id, createdAt: _c, updatedAt: _u, session, sessionId: _s, verification: _v, lastVerifiedAt: _l, verifiedById: _b, reviewDueAt: _r, verificationNote: _n, ...rest } = source;
  const created = await prisma.admRequirement.create({
    data: {
      ...rest,
      utmeRules: rest.utmeRules as Prisma.InputJsonValue,
      olevelRules: rest.olevelRules as Prisma.InputJsonValue,
      sessionId: toSessionId,
      verification: AdmVerification.UNVERIFIED,
      verificationNote: `Copied from ${session.name}. Check it against this session's official requirements before verifying.`,
      collectedAt: new Date(),
    },
  });
  await prisma.admVerificationEvent.create({
    data: { entityType: 'REQUIREMENT', entityId: created.id, toStatus: AdmVerification.UNVERIFIED, note: `Copied from ${session.name}`, actorId },
  });
  return created;
}

export async function deleteRequirement(id: string) {
  await prisma.admRequirement.delete({ where: { id } });
  return { deleted: true };
}

// ---------------------------------------------------------------------------
// Cut-offs
// ---------------------------------------------------------------------------

export const cutoffSchema = z.object({
  institutionId: z.string().max(40).nullable().optional(),
  institutionType: institutionTypeEnum.nullable().optional(),
  offeringId: z.string().max(40).nullable().optional(),
  sessionId: z.string().min(1).max(40),
  kind: cutoffKindEnum,
  scoreType: scoreTypeEnum,
  value: z.number().min(0).max(1000),
  maxScore: z.number().int().min(1).max(1000).nullable().optional(),
  label: optionalText(120),
  notes: optionalText(1000),
  sourceId: z.string().min(1, 'Choose the source this cut-off comes from').max(40),
});

async function normaliseCutoff(input: z.infer<typeof cutoffSchema>) {
  await assertSource(input.sourceId, true);
  const maxScore = input.maxScore ?? (input.scoreType === 'UTME' ? 400 : 100);
  if (input.scoreType === 'UTME' && maxScore !== 400) throw new AppError(400, 'UTME cut-offs are out of 400.');
  if (input.value > maxScore) throw new AppError(400, `The cut-off (${input.value}) is above the maximum score (${maxScore}).`);
  if (input.kind === 'NATIONAL_MINIMUM') {
    if (!input.institutionType) throw new AppError(400, 'Choose the type of institution this national minimum applies to.');
    if (input.scoreType !== 'UTME') throw new AppError(400, 'National minimums are UTME scores.');
    return { ...input, maxScore, institutionId: null, offeringId: null };
  }
  if (!input.institutionId) throw new AppError(400, 'Choose the institution.');
  if (input.offeringId) {
    const offering = await prisma.admOffering.findFirst({ where: { id: input.offeringId, institutionId: input.institutionId }, select: { id: true } });
    if (!offering) throw new AppError(400, 'That course is not offered by this institution.');
  }
  if (input.kind === 'INSTITUTION_MINIMUM' && input.offeringId) throw new AppError(400, "An institution's general minimum is not tied to one course.");
  return { ...input, maxScore, institutionType: null, offeringId: input.offeringId ?? null };
}

function cutoffData(input: Awaited<ReturnType<typeof normaliseCutoff>>) {
  return {
    institutionId: input.institutionId ?? null,
    institutionType: input.institutionType ?? null,
    offeringId: input.offeringId ?? null,
    sessionId: input.sessionId,
    kind: input.kind,
    scoreType: input.scoreType,
    value: input.value,
    maxScore: input.maxScore,
    label: input.label ?? null,
    notes: input.notes ?? null,
    sourceId: input.sourceId,
  };
}

export async function listCutoffsForAdmin(query: { institutionId?: string; offeringId?: string; sessionId?: string; national?: boolean; page: number; pageSize: number }) {
  const where: Prisma.AdmCutoffWhereInput = {
    ...(query.national ? { kind: 'NATIONAL_MINIMUM' } : {}),
    ...(query.institutionId ? { institutionId: query.institutionId } : {}),
    ...(query.offeringId ? { offeringId: query.offeringId } : {}),
    ...(query.sessionId ? { sessionId: query.sessionId } : {}),
  };
  const [total, rows] = await Promise.all([
    prisma.admCutoff.count({ where }),
    prisma.admCutoff.findMany({
      where,
      orderBy: [{ session: { startYear: 'desc' } }, { kind: 'asc' }],
      ...paginate(query.page, query.pageSize),
      include: {
        session: true,
        source: sourceSelect,
        institution: { select: { id: true, name: true, slug: true } },
        offering: { select: { id: true, course: { select: { name: true } } } },
      },
    }),
  ]);
  return { total, items: rows.map((row) => ({ ...row, value: toNumber(row.value), effectiveVerification: effectiveVerification(row) })) };
}

export async function createCutoff(input: z.infer<typeof cutoffSchema>) {
  const data = cutoffData(await normaliseCutoff(input));
  return prisma.admCutoff.create({ data: { ...data, collectedAt: new Date() } });
}

export async function updateCutoff(actorId: string, id: string, input: z.infer<typeof cutoffSchema>) {
  const data = cutoffData(await normaliseCutoff(input));
  return prisma.$transaction(async (db) => {
    const current = await db.admCutoff.findUnique({ where: { id } });
    if (!current) throw new AppError(404, 'Cut-off not found');
    return db.admCutoff.update({ where: { id }, data: { ...data, ...(await reverify(db, 'CUTOFF', current, actorId)) } });
  });
}

export async function deleteCutoff(id: string) {
  await prisma.admCutoff.delete({ where: { id } });
  return { deleted: true };
}

// ---------------------------------------------------------------------------
// Aggregate formulas
// ---------------------------------------------------------------------------

export const formulaSchema = z.object({
  institutionId: z.string().min(1).max(40),
  sessionId: z.string().min(1).max(40),
  name: z.string().trim().min(2).max(120),
  offeringIds: z.array(z.string().min(1).max(40)).max(500).default([]),
  components: z.array(formulaComponentSchema).min(1).max(6),
  rounding: roundingSchema.default({ mode: 'NONE', decimals: 2 }),
  maxScore: z.number().min(1).max(1000),
  explanation: optionalText(3000),
  sourceId: z.string().min(1, 'Choose the source this formula comes from').max(40),
});

async function checkFormula(input: z.infer<typeof formulaSchema>) {
  await assertSource(input.sourceId, true);
  const problems = validateFormula({ name: input.name, maxScore: input.maxScore, components: input.components, rounding: input.rounding });
  if (problems.length) throw new AppError(400, problems.join(' '));
  if (input.offeringIds.length) {
    const count = await prisma.admOffering.count({ where: { id: { in: input.offeringIds }, institutionId: input.institutionId } });
    if (count !== new Set(input.offeringIds).size) throw new AppError(400, 'Some chosen courses are not offered by this institution.');
  }
}

function formulaData(input: z.infer<typeof formulaSchema>) {
  return {
    sessionId: input.sessionId,
    name: input.name,
    offeringIds: Array.from(new Set(input.offeringIds)),
    components: input.components as unknown as Prisma.InputJsonValue,
    rounding: input.rounding as unknown as Prisma.InputJsonValue,
    maxScore: input.maxScore,
    explanation: input.explanation ?? null,
    sourceId: input.sourceId,
  };
}

export async function createFormula(input: z.infer<typeof formulaSchema>) {
  await checkFormula(input);
  return prisma.admFormula
    .create({ data: { institutionId: input.institutionId, ...formulaData(input), collectedAt: new Date() } })
    .catch((error) => prismaConflict(error, 'This institution already has a formula with that name for the session.'));
}

export async function updateFormula(actorId: string, id: string, input: z.infer<typeof formulaSchema>) {
  await checkFormula(input);
  return prisma
    .$transaction(async (db) => {
      const current = await db.admFormula.findUnique({ where: { id } });
      if (!current) throw new AppError(404, 'Formula not found');
      if (current.institutionId !== input.institutionId) throw new AppError(400, 'A formula cannot move to another institution.');
      return db.admFormula.update({ where: { id }, data: { ...formulaData(input), ...(await reverify(db, 'FORMULA', current, actorId)) } });
    })
    .catch((error) => prismaConflict(error, 'This institution already has a formula with that name for the session.'));
}

export async function deleteFormula(id: string) {
  await prisma.admFormula.delete({ where: { id } });
  return { deleted: true };
}

export const formulaTestSchema = z.object({
  formula: formulaSchema.pick({ name: true, components: true, rounding: true, maxScore: true }),
  utmeTotal: z.number().min(0).max(400).nullable().optional(),
  postUtme: z.object({ score: z.number().min(0), maxScore: z.number().min(1) }).nullable().optional(),
  olevelGrades: z.record(z.string(), z.string()).nullable().optional(),
});

/** Runs a formula on sample scores so staff can check it against the brochure. */
export function testFormula(input: z.infer<typeof formulaTestSchema>) {
  const problems = validateFormula(input.formula);
  return {
    problems,
    result: computeAggregate(input.formula, {
      utmeTotal: input.utmeTotal ?? null,
      postUtme: input.postUtme ?? null,
      olevelGrades: input.olevelGrades ?? null,
    }),
  };
}

// ---------------------------------------------------------------------------
// Facts and announcements
// ---------------------------------------------------------------------------

export const factSchema = z.object({
  institutionId: z.string().min(1).max(40),
  sessionId: z.string().max(40).nullable().optional(),
  kind: factKindEnum,
  title: z.string().trim().min(2).max(160),
  body: z.string().trim().min(2).max(6000),
  amountMin: z.number().int().min(0).nullable().optional(),
  amountMax: z.number().int().min(0).nullable().optional(),
  eventDate: z.coerce.date().nullable().optional(),
  sortOrder: z.number().int().min(0).max(1000).default(0),
  sourceId: z.string().max(40).nullable().optional(),
});

function factData(input: z.infer<typeof factSchema>) {
  if (input.amountMin != null && input.amountMax != null && input.amountMin > input.amountMax) {
    throw new AppError(400, 'The lowest amount cannot be above the highest.');
  }
  return {
    sessionId: input.sessionId ?? null,
    kind: input.kind,
    title: input.title,
    body: input.body,
    amountMin: input.amountMin ?? null,
    amountMax: input.amountMax ?? null,
    eventDate: input.eventDate ?? null,
    sortOrder: input.sortOrder,
    sourceId: input.sourceId ?? null,
  };
}

export async function createFact(input: z.infer<typeof factSchema>) {
  await assertSource(input.sourceId, input.kind === 'FEES');
  return prisma.admFact.create({ data: { institutionId: input.institutionId, ...factData(input), collectedAt: new Date() } });
}

export async function updateFact(actorId: string, id: string, input: z.infer<typeof factSchema>) {
  await assertSource(input.sourceId, input.kind === 'FEES');
  return prisma.$transaction(async (db) => {
    const current = await db.admFact.findUnique({ where: { id } });
    if (!current) throw new AppError(404, 'Fact not found');
    return db.admFact.update({ where: { id }, data: { ...factData(input), ...(await reverify(db, 'FACT', current, actorId)) } });
  });
}

export async function deleteFact(id: string) {
  await prisma.admFact.delete({ where: { id } });
  return { deleted: true };
}

export const announcementSchema = z.object({
  institutionId: z.string().min(1).max(40),
  sessionId: z.string().max(40).nullable().optional(),
  kind: announcementKindEnum,
  title: z.string().trim().min(4).max(160),
  body: z.string().trim().min(10).max(6000),
  eventDate: z.coerce.date().nullable().optional(),
  deadline: z.coerce.date().nullable().optional(),
  sourceId: z.string().max(40).nullable().optional(),
});

function announcementData(input: z.infer<typeof announcementSchema>) {
  return {
    sessionId: input.sessionId ?? null,
    kind: input.kind,
    title: input.title,
    body: input.body,
    eventDate: input.eventDate ?? null,
    deadline: input.deadline ?? null,
    sourceId: input.sourceId ?? null,
  };
}

export async function listAnnouncementsForAdmin(query: { institutionId?: string; status?: string; page: number; pageSize: number }) {
  const where: Prisma.AdmAnnouncementWhereInput = {
    ...(query.institutionId ? { institutionId: query.institutionId } : {}),
    ...(query.status ? { status: query.status as AdmPublishStatus } : {}),
  };
  const [total, rows] = await Promise.all([
    prisma.admAnnouncement.count({ where }),
    prisma.admAnnouncement.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      ...paginate(query.page, query.pageSize),
      include: { institution: { select: { id: true, name: true, slug: true } }, session: true, source: sourceSelect },
    }),
  ]);
  return { total, items: rows.map((row) => ({ ...row, effectiveVerification: effectiveVerification(row) })) };
}

export async function createAnnouncement(actorId: string, input: z.infer<typeof announcementSchema>) {
  await assertSource(input.sourceId, false);
  return prisma.admAnnouncement.create({ data: { institutionId: input.institutionId, ...announcementData(input), createdById: actorId, collectedAt: new Date() } });
}

export async function updateAnnouncement(actorId: string, id: string, input: z.infer<typeof announcementSchema>) {
  await assertSource(input.sourceId, false);
  return prisma.$transaction(async (db) => {
    const current = await db.admAnnouncement.findUnique({ where: { id } });
    if (!current) throw new AppError(404, 'Announcement not found');
    return db.admAnnouncement.update({ where: { id }, data: { ...announcementData(input), ...(await reverify(db, 'ANNOUNCEMENT', current, actorId)) } });
  });
}

/**
 * Publishes an announcement. Followers of the institution are notified once,
 * and only when the announcement is verified, so unconfirmed news is never
 * pushed to learners.
 */
export async function publishAnnouncement(id: string, status: 'PUBLISHED' | 'ARCHIVED') {
  const announcement = await prisma.admAnnouncement.findUnique({ where: { id }, include: { institution: { select: { id: true, name: true, slug: true, status: true } } } });
  if (!announcement) throw new AppError(404, 'Announcement not found');
  if (status === 'ARCHIVED') {
    await prisma.admAnnouncement.update({ where: { id }, data: { status } });
    return { status, notified: 0 };
  }
  if (announcement.institution.status !== AdmPublishStatus.PUBLISHED) throw new AppError(409, 'Publish the institution first.');
  await prisma.admAnnouncement.update({ where: { id }, data: { status, publishedAt: announcement.publishedAt ?? new Date() } });

  const trusted = TRUSTED.includes(effectiveVerification(announcement));
  if (!trusted || announcement.notifiedAt) {
    return { status, notified: 0, reason: announcement.notifiedAt ? 'Followers were already told about this announcement.' : 'Followers are told once the announcement is verified.' };
  }
  const claimed = await prisma.admAnnouncement.updateMany({ where: { id, notifiedAt: null }, data: { notifiedAt: new Date() } });
  if (claimed.count === 0) return { status, notified: 0 };
  const followers = await prisma.admSavedInstitution.findMany({
    where: { institutionId: announcement.institutionId, notify: true, user: { status: 'ACTIVE' } },
    select: { user: { select: { id: true, role: true } } },
  });
  if (followers.length) {
    await createNotifications(
      followers.map((follower) => ({
        userId: follower.user.id,
        role: follower.user.role,
        title: `${announcement.institution.name}: ${announcement.title}`,
        body: announcement.body.length > 280 ? `${announcement.body.slice(0, 277)}…` : announcement.body,
        link: `/admissions/universities/${announcement.institution.slug}`,
      })),
    );
  }
  return { status, notified: followers.length };
}

export async function deleteAnnouncement(id: string) {
  await prisma.admAnnouncement.delete({ where: { id } });
  return { deleted: true };
}

// ---------------------------------------------------------------------------
// Verification workflow
// ---------------------------------------------------------------------------

export const verifySchema = z.object({
  entityType: z.enum(ENTITY_TYPES),
  entityId: z.string().min(1).max(40),
  status: verificationEnum,
  sourceId: z.string().max(40).nullable().optional(),
  note: optionalText(1000),
  // When the record should be checked again; defaults to a year from now.
  reviewDueAt: z.coerce.date().nullable().optional(),
});

export async function verifyRecord(actorId: string, input: z.infer<typeof verifySchema>) {
  const now = new Date();
  return prisma.$transaction(async (db) => {
    const delegate = delegateFor(db, input.entityType);
    const current = await delegate.findUnique({ where: { id: input.entityId } });
    if (!current) throw new AppError(404, 'Record not found');
    const sourceId = input.sourceId ?? current.sourceId;
    const trusted = input.status === 'VERIFIED' || input.status === 'OFFICIAL';
    if (trusted) {
      if (!sourceId) throw new AppError(400, 'A record can only be verified against a source. Add the source first.');
      const source = await db.admDataSource.findUnique({ where: { id: sourceId }, select: { sourceType: true } });
      if (!source) throw new AppError(400, 'Source not found');
      if (input.status === 'OFFICIAL' && !OFFICIAL_SOURCES.includes(source.sourceType)) {
        throw new AppError(400, 'Only information from the institution or JAMB can be marked official.');
      }
      if (input.reviewDueAt && input.reviewDueAt <= now) throw new AppError(400, 'The next review date must be in the future.');
    }
    await delegate.update({
      where: { id: input.entityId },
      data: {
        verification: input.status,
        verificationNote: input.note ?? null,
        sourceId,
        ...(trusted
          ? { lastVerifiedAt: now, verifiedById: actorId, reviewDueAt: input.reviewDueAt ?? new Date(now.getTime() + 365 * DAY) }
          : {}),
      },
    });
    return db.admVerificationEvent.create({
      data: {
        entityType: input.entityType,
        entityId: input.entityId,
        fromStatus: current.verification,
        toStatus: input.status,
        note: input.note ?? null,
        sourceId,
        actorId,
      },
    });
  });
}

export function verificationHistory(entityType: EntityType, entityId: string) {
  return prisma.admVerificationEvent.findMany({ where: { entityType, entityId }, orderBy: { createdAt: 'desc' }, take: 100 });
}

/** Records needing attention: unverified, outdated or due for review soon. */
export async function verificationQueue(query: { kind: 'unverified' | 'due' | 'outdated'; page: number; pageSize: number }) {
  const soon = new Date(Date.now() + 30 * DAY);
  const where =
    query.kind === 'unverified'
      ? { verification: AdmVerification.UNVERIFIED }
      : query.kind === 'outdated'
        ? { OR: [{ verification: AdmVerification.OUTDATED }, { verification: { in: TRUSTED }, reviewDueAt: { lt: new Date() } }] }
        : { verification: { in: TRUSTED }, reviewDueAt: { gte: new Date(), lt: soon } };
  const take = query.pageSize;
  const [requirements, cutoffs, formulas, institutions] = await Promise.all([
    prisma.admRequirement.findMany({
      where: where as Prisma.AdmRequirementWhereInput,
      take,
      orderBy: { updatedAt: 'desc' },
      select: { id: true, verification: true, reviewDueAt: true, updatedAt: true, session: { select: { name: true } }, offering: { select: { institution: { select: { id: true, name: true } }, course: { select: { name: true } } } } },
    }),
    prisma.admCutoff.findMany({
      where: where as Prisma.AdmCutoffWhereInput,
      take,
      orderBy: { updatedAt: 'desc' },
      select: { id: true, kind: true, value: true, verification: true, reviewDueAt: true, updatedAt: true, session: { select: { name: true } }, institution: { select: { id: true, name: true } }, offering: { select: { course: { select: { name: true } } } } },
    }),
    prisma.admFormula.findMany({
      where: where as Prisma.AdmFormulaWhereInput,
      take,
      orderBy: { updatedAt: 'desc' },
      select: { id: true, name: true, verification: true, reviewDueAt: true, updatedAt: true, session: { select: { name: true } }, institution: { select: { id: true, name: true } } },
    }),
    prisma.admInstitution.findMany({
      where: where as Prisma.AdmInstitutionWhereInput,
      take,
      orderBy: { updatedAt: 'desc' },
      select: { id: true, name: true, verification: true, reviewDueAt: true, updatedAt: true, status: true },
    }),
  ]);
  return {
    requirements: requirements.map((row) => ({ entityType: 'REQUIREMENT', id: row.id, title: `${row.offering.course.name} requirements (${row.session.name})`, institution: row.offering.institution, verification: row.verification, reviewDueAt: row.reviewDueAt, updatedAt: row.updatedAt })),
    cutoffs: cutoffs.map((row) => ({ entityType: 'CUTOFF', id: row.id, title: `${row.offering?.course.name ?? 'General'} ${row.kind.toLowerCase().replaceAll('_', ' ')} ${toNumber(row.value)} (${row.session.name})`, institution: row.institution, verification: row.verification, reviewDueAt: row.reviewDueAt, updatedAt: row.updatedAt })),
    formulas: formulas.map((row) => ({ entityType: 'FORMULA', id: row.id, title: `${row.name} (${row.session.name})`, institution: row.institution, verification: row.verification, reviewDueAt: row.reviewDueAt, updatedAt: row.updatedAt })),
    institutions: institutions.map((row) => ({ entityType: 'INSTITUTION', id: row.id, title: row.name, institution: { id: row.id, name: row.name }, verification: row.verification, reviewDueAt: row.reviewDueAt, updatedAt: row.updatedAt })),
  };
}

// ---------------------------------------------------------------------------
// Bulk import and export (JSON rows; the admin page converts CSV to rows)
// ---------------------------------------------------------------------------

const importRow = {
  institutions: z.object({
    name: z.string().trim().min(3).max(200),
    shortName: z.string().trim().max(30).optional(),
    type: institutionTypeEnum,
    ownership: ownershipEnum,
    state: z.enum(NIGERIAN_STATES),
    city: z.string().trim().max(80).optional(),
    website: optionalUrl,
    admissionPortal: optionalUrl,
  }),
  courses: z.object({
    name: z.string().trim().min(2).max(160),
    field: z.string().trim().min(2).max(80),
    degree: z.string().trim().max(40).optional(),
    durationYears: z.coerce.number().int().min(1).max(8).optional(),
    aliases: z.union([z.array(z.string()), z.string()]).optional(),
  }),
  offerings: z.object({
    institution: z.string().trim().min(2).max(120),
    course: z.string().trim().min(2).max(120),
    faculty: z.string().trim().max(160).optional(),
    department: z.string().trim().max(160).optional(),
  }),
  cutoffs: z.object({
    institution: z.string().trim().max(120).optional(),
    course: z.string().trim().max(120).optional(),
    institutionType: institutionTypeEnum.optional(),
    session: z.string().trim().regex(/^\d{4}\/\d{4}$/, 'Session like 2025/2026'),
    kind: cutoffKindEnum,
    scoreType: scoreTypeEnum,
    value: z.coerce.number().min(0).max(1000),
    maxScore: z.coerce.number().int().min(1).max(1000).optional(),
    label: z.string().trim().max(120).optional(),
  }),
  requirements: z.object({
    institution: z.string().trim().min(2).max(120),
    course: z.string().trim().min(2).max(120),
    session: z.string().trim().regex(/^\d{4}\/\d{4}$/, 'Session like 2025/2026'),
    minUtmeScore: z.coerce.number().int().min(0).max(400).optional(),
    utmeRules: utmeRulesSchema,
    olevelRules: olevelRulesSchema,
    olevelMinCredits: z.coerce.number().int().min(0).max(9).default(5),
    olevelMaxSittings: z.coerce.number().int().min(1).max(3).default(2),
    postUtmeRequired: z.boolean().default(false),
    otherConditions: z.array(z.string().trim().min(3).max(300)).max(15).default([]),
  }),
} as const;

export type ImportKind = keyof typeof importRow;
export const importSchema = z.object({
  kind: z.enum(['institutions', 'courses', 'offerings', 'cutoffs', 'requirements']),
  rows: z.array(z.record(z.string(), z.unknown())).min(1).max(1000),
  sourceId: z.string().max(40).nullable().optional(),
  dryRun: z.boolean().default(true),
});

type RowResult = { row: number; ok: boolean; action?: 'created' | 'updated' | 'skipped'; message?: string };

export async function importRows(actorId: string, input: z.infer<typeof importSchema>) {
  const needsSource = input.kind === 'cutoffs' || input.kind === 'requirements';
  await assertSource(input.sourceId, needsSource);
  const sessions = await prisma.admAcademicSession.findMany();
  const sessionByName = new Map(sessions.map((session) => [session.name, session.id]));
  const results: RowResult[] = [];

  for (const [index, raw] of input.rows.entries()) {
    const row = index + 1;
    // Exports write empty cells as null; treat them as absent so exported files re-import as they are.
    const cleaned = raw && typeof raw === 'object' && !Array.isArray(raw)
      ? Object.fromEntries(Object.entries(raw as Record<string, unknown>).filter(([, value]) => value !== null && value !== ''))
      : raw;
    const parsed = importRow[input.kind].safeParse(cleaned);
    if (!parsed.success) {
      results.push({ row, ok: false, message: parsed.error.issues.map((issue) => `${issue.path.join('.') || 'row'}: ${issue.message}`).join('; ') });
      continue;
    }
    try {
      const action = await importOne(actorId, input.kind, parsed.data, { dryRun: input.dryRun, sourceId: input.sourceId ?? null, sessionByName });
      results.push({ row, ok: true, action });
    } catch (error) {
      results.push({ row, ok: false, message: error instanceof AppError ? error.message : 'Could not import this row.' });
      if (!(error instanceof AppError)) console.error('[admissions] import row failed', error);
    }
  }
  return {
    dryRun: input.dryRun,
    total: results.length,
    ok: results.filter((result) => result.ok).length,
    failed: results.filter((result) => !result.ok).length,
    results,
  };
}

async function findInstitutionRef(ref: string) {
  const institution = await prisma.admInstitution.findFirst({
    where: { OR: [{ slug: ref }, { shortName: { equals: ref, mode: 'insensitive' } }, { name: { equals: ref, mode: 'insensitive' } }] },
    select: { id: true },
  });
  if (!institution) throw new AppError(400, `Institution "${ref}" not found`);
  return institution.id;
}

async function findCourseRef(ref: string) {
  const course = await prisma.admCourse.findFirst({ where: { OR: [{ slug: ref }, { name: { equals: ref, mode: 'insensitive' } }] }, select: { id: true } });
  if (!course) throw new AppError(400, `Course "${ref}" not found`);
  return course.id;
}

async function importOne(
  actorId: string,
  kind: ImportKind,
  data: unknown,
  options: { dryRun: boolean; sourceId: string | null; sessionByName: Map<string, string> },
): Promise<'created' | 'updated' | 'skipped'> {
  const sessionId = (name: string) => {
    const id = options.sessionByName.get(name);
    if (!id) throw new AppError(400, `Session ${name} is not set up`);
    return id;
  };
  switch (kind) {
    case 'institutions': {
      const row = data as z.infer<typeof importRow.institutions>;
      const existing = await prisma.admInstitution.findFirst({ where: { name: { equals: row.name, mode: 'insensitive' } }, select: { id: true } });
      if (existing) return 'skipped';
      if (options.dryRun) return 'created';
      await createInstitution({ ...row, isDemo: false, sourceId: options.sourceId });
      return 'created';
    }
    case 'courses': {
      const row = data as z.infer<typeof importRow.courses>;
      const existing = await prisma.admCourse.findFirst({ where: { name: { equals: row.name, mode: 'insensitive' } }, select: { id: true } });
      if (existing) return 'skipped';
      if (options.dryRun) return 'created';
      const aliases = typeof row.aliases === 'string' ? row.aliases.split(/[;|]/).map((alias) => alias.trim()).filter(Boolean) : row.aliases ?? [];
      await createCourse({ name: row.name, field: row.field, degree: row.degree ?? null, durationYears: row.durationYears ?? null, careers: [], aliases });
      return 'created';
    }
    case 'offerings': {
      const row = data as z.infer<typeof importRow.offerings>;
      const institutionId = await findInstitutionRef(row.institution);
      const courseId = await findCourseRef(row.course);
      const existing = await prisma.admOffering.findUnique({ where: { institutionId_courseId: { institutionId, courseId } }, select: { id: true } });
      if (existing) return 'skipped';
      if (options.dryRun) return 'created';
      let facultyId: string | null = null;
      if (row.faculty) {
        const faculty = await prisma.admFaculty.upsert({
          where: { institutionId_slug: { institutionId, slug: slugify(row.faculty) } },
          create: { institutionId, name: row.faculty, slug: slugify(row.faculty) },
          update: {},
        });
        facultyId = faculty.id;
      }
      let departmentId: string | null = null;
      if (row.department) {
        const department = await prisma.admDepartment.upsert({
          where: { institutionId_slug: { institutionId, slug: slugify(row.department) } },
          create: { institutionId, facultyId, name: row.department, slug: slugify(row.department) },
          update: {},
        });
        departmentId = department.id;
      }
      await createOffering({ institutionId, courseId, facultyId, departmentId, status: 'PUBLISHED', sourceId: options.sourceId });
      return 'created';
    }
    case 'cutoffs': {
      const row = data as z.infer<typeof importRow.cutoffs>;
      const institutionId = row.institution ? await findInstitutionRef(row.institution) : null;
      let offeringId: string | null = null;
      if (row.course) {
        if (!institutionId) throw new AppError(400, 'A course cut-off needs the institution.');
        const courseId = await findCourseRef(row.course);
        const offering = await prisma.admOffering.findUnique({ where: { institutionId_courseId: { institutionId, courseId } }, select: { id: true } });
        if (!offering) throw new AppError(400, `${row.course} is not offered at ${row.institution}`);
        offeringId = offering.id;
      }
      const input = {
        institutionId,
        institutionType: row.institutionType ?? null,
        offeringId,
        sessionId: sessionId(row.session),
        kind: row.kind,
        scoreType: row.scoreType,
        value: row.value,
        maxScore: row.maxScore ?? null,
        label: row.label ?? null,
        notes: null,
        sourceId: options.sourceId!,
      };
      const normalised = await normaliseCutoff(input);
      const existing = await prisma.admCutoff.findFirst({
        where: { institutionId: normalised.institutionId, institutionType: normalised.institutionType, offeringId: normalised.offeringId, sessionId: normalised.sessionId, kind: normalised.kind, scoreType: normalised.scoreType, label: normalised.label ?? null },
        select: { id: true },
      });
      if (options.dryRun) return existing ? 'updated' : 'created';
      if (existing) {
        await updateCutoff(actorId, existing.id, input);
        return 'updated';
      }
      await createCutoff(input);
      return 'created';
    }
    case 'requirements': {
      const row = data as z.infer<typeof importRow.requirements>;
      const institutionId = await findInstitutionRef(row.institution);
      const courseId = await findCourseRef(row.course);
      const offering = await prisma.admOffering.findUnique({ where: { institutionId_courseId: { institutionId, courseId } }, select: { id: true } });
      if (!offering) throw new AppError(400, `${row.course} is not offered at ${row.institution}`);
      await checkRuleSubjects(row.utmeRules, row.olevelRules);
      const session = sessionId(row.session);
      const existing = await prisma.admRequirement.findUnique({ where: { offeringId_sessionId: { offeringId: offering.id, sessionId: session } }, select: { id: true } });
      if (options.dryRun) return existing ? 'updated' : 'created';
      await upsertRequirement(actorId, {
        offeringId: offering.id,
        sessionId: session,
        minUtmeScore: row.minUtmeScore ?? null,
        utmeRules: row.utmeRules,
        olevelRules: row.olevelRules,
        olevelMinCredits: row.olevelMinCredits,
        olevelMaxSittings: row.olevelMaxSittings,
        acceptedBodies: ['WAEC', 'NECO', 'NABTEB', 'WAEC_GCE', 'NECO_GCE'],
        postUtmeRequired: row.postUtmeRequired,
        otherConditions: row.otherConditions,
        sourceId: options.sourceId!,
      });
      return existing ? 'updated' : 'created';
    }
  }
}

export async function exportRows(kind: ImportKind, institutionId?: string) {
  switch (kind) {
    case 'institutions':
      return (await prisma.admInstitution.findMany({ where: institutionId ? { id: institutionId } : {}, orderBy: { name: 'asc' }, include: { source: true } })).map((row) => ({
        name: row.name,
        shortName: row.shortName,
        slug: row.slug,
        type: row.type,
        ownership: row.ownership,
        state: row.state,
        city: row.city,
        website: row.website,
        admissionPortal: row.admissionPortal,
        status: row.status,
        isDemo: row.isDemo,
        verification: effectiveVerification(row),
        source: row.source?.url ?? row.source?.title ?? null,
      }));
    case 'courses':
      return (await prisma.admCourse.findMany({ orderBy: { name: 'asc' } })).map((row) => ({
        name: row.name,
        slug: row.slug,
        field: row.field,
        degree: row.degree,
        durationYears: row.durationYears,
        aliases: row.aliases.join('; '),
      }));
    case 'offerings':
      return (
        await prisma.admOffering.findMany({
          where: institutionId ? { institutionId } : {},
          include: { institution: { select: { slug: true } }, course: { select: { slug: true } }, faculty: { select: { name: true } }, department: { select: { name: true } } },
          orderBy: [{ institution: { name: 'asc' } }, { course: { name: 'asc' } }],
        })
      ).map((row) => ({ institution: row.institution.slug, course: row.course.slug, faculty: row.faculty?.name ?? null, department: row.department?.name ?? null, status: row.status, verification: effectiveVerification(row) }));
    case 'cutoffs':
      return (
        await prisma.admCutoff.findMany({
          where: institutionId ? { institutionId } : {},
          include: { institution: { select: { slug: true } }, offering: { select: { course: { select: { slug: true } } } }, session: true, source: true },
          orderBy: [{ session: { startYear: 'desc' } }],
        })
      ).map((row) => ({
        institution: row.institution?.slug ?? null,
        course: row.offering?.course.slug ?? null,
        institutionType: row.institutionType,
        session: row.session.name,
        kind: row.kind,
        scoreType: row.scoreType,
        value: toNumber(row.value),
        maxScore: row.maxScore,
        label: row.label,
        verification: effectiveVerification(row),
        source: row.source?.url ?? row.source?.title ?? null,
      }));
    case 'requirements':
      return (
        await prisma.admRequirement.findMany({
          where: institutionId ? { offering: { institutionId } } : {},
          include: { offering: { select: { institution: { select: { slug: true } }, course: { select: { slug: true } } } }, session: true, source: true },
        })
      ).map((row) => ({
        institution: row.offering.institution.slug,
        course: row.offering.course.slug,
        session: row.session.name,
        minUtmeScore: row.minUtmeScore,
        utmeRules: row.utmeRules,
        olevelRules: row.olevelRules,
        olevelMinCredits: row.olevelMinCredits,
        olevelMaxSittings: row.olevelMaxSittings,
        postUtmeRequired: row.postUtmeRequired,
        otherConditions: row.otherConditions,
        verification: effectiveVerification(row),
        source: row.source?.url ?? row.source?.title ?? null,
      }));
  }
}
