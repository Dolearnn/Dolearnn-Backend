import { AdmPublishStatus, Prisma } from '@prisma/client';
import { AppError } from '../../lib/http';
import { prisma } from '../../lib/prisma';
import { liveOfferingWhere, requirementForSession, toFormulaInput } from './data';
import { parseOlevelRules, parseUtmeRules } from './schemas';
import {
  currentSession,
  getSessions,
  getSubjects,
  NIGERIAN_STATES,
  paginate,
  provenance,
  recordEvent,
  sourceSelect,
  subjectNamer,
  toNumber,
} from './shared';

/*
 * Public reads: the institution and course directories, profiles, cut-off
 * history and comparisons. Only published records appear. Every figure
 * carries its verification status and source.
 */

const published = AdmPublishStatus.PUBLISHED;

// ---------------------------------------------------------------------------
// Reference data
// ---------------------------------------------------------------------------

export async function getMeta() {
  const [subjects, sessions, categories, fields, counts, current] = await Promise.all([
    getSubjects(),
    getSessions(),
    prisma.admConsultCategory.findMany({ where: { active: true }, orderBy: { sortOrder: 'asc' } }),
    prisma.admCourse.findMany({ distinct: ['field'], select: { field: true }, orderBy: { field: 'asc' } }),
    Promise.all([
      prisma.admInstitution.count({ where: { status: published } }),
      prisma.admCourse.count({ where: { offerings: { some: liveOfferingWhere } } }),
      prisma.admOffering.count({ where: liveOfferingWhere }),
    ]),
    currentSession(),
  ]);
  return {
    states: NIGERIAN_STATES,
    subjects,
    sessions: sessions.map((session) => ({ id: session.id, name: session.name, startYear: session.startYear, isCurrent: session.isCurrent })),
    currentSession: current ? { id: current.id, name: current.name, startYear: current.startYear } : null,
    categories,
    fields: fields.map((entry) => entry.field),
    counts: { institutions: counts[0], courses: counts[1], offerings: counts[2] },
  };
}

// ---------------------------------------------------------------------------
// Requirements as learners see them
// ---------------------------------------------------------------------------

type RequirementRow = Prisma.AdmRequirementGetPayload<{ include: { session: true; source: typeof sourceSelect } }>;

export function serializeRequirement(row: RequirementRow, subjectName: (code: string) => string) {
  const named = (codes: string[]) => codes.map((code) => ({ code, name: subjectName(code) }));
  return {
    id: row.id,
    session: { id: row.session.id, name: row.session.name, startYear: row.session.startYear },
    minUtmeScore: row.minUtmeScore,
    utmeRules: parseUtmeRules(row.utmeRules).map((rule) => ({ ...rule, subjects: named(rule.from) })),
    olevelRules: parseOlevelRules(row.olevelRules).map((rule) => ({ ...rule, subjects: named(rule.from) })),
    olevelMinCredits: row.olevelMinCredits,
    olevelMaxSittings: row.olevelMaxSittings,
    acceptedBodies: row.acceptedBodies,
    postUtmeRequired: row.postUtmeRequired,
    postUtmeMinScore: toNumber(row.postUtmeMinScore),
    postUtmeMaxScore: row.postUtmeMaxScore,
    directEntry: row.directEntry,
    otherConditions: row.otherConditions,
    notes: row.notes,
    ...provenance(row),
  };
}

type CutoffRow = Prisma.AdmCutoffGetPayload<{ include: { session: true; source: typeof sourceSelect } }>;

export function serializeCutoff(row: CutoffRow) {
  return {
    id: row.id,
    kind: row.kind,
    scoreType: row.scoreType,
    value: toNumber(row.value),
    maxScore: row.maxScore,
    label: row.label,
    notes: row.notes,
    offeringId: row.offeringId,
    institutionId: row.institutionId,
    institutionType: row.institutionType,
    session: { id: row.session.id, name: row.session.name, startYear: row.session.startYear },
    ...provenance(row),
  };
}

type FormulaRow = Prisma.AdmFormulaGetPayload<{ include: { session: true; source: typeof sourceSelect } }>;

export function serializeFormula(row: FormulaRow) {
  const formula = toFormulaInput(row);
  return {
    id: row.id,
    name: row.name,
    session: { id: row.session.id, name: row.session.name, startYear: row.session.startYear },
    offeringIds: row.offeringIds,
    components: formula.components,
    rounding: formula.rounding,
    maxScore: formula.maxScore,
    explanation: row.explanation,
    ...provenance(row),
  };
}

// ---------------------------------------------------------------------------
// Institutions
// ---------------------------------------------------------------------------

export type InstitutionQuery = {
  q?: string;
  type?: string;
  ownership?: string;
  state?: string;
  course?: string;
  faculty?: string;
  sort?: 'name' | 'state' | 'courses';
  page: number;
  pageSize: number;
};

export async function listInstitutions(query: InstitutionQuery, userId?: string) {
  const q = query.q?.trim();
  const where: Prisma.AdmInstitutionWhereInput = {
    status: published,
    ...(query.type ? { type: query.type as never } : {}),
    ...(query.ownership ? { ownership: query.ownership as never } : {}),
    ...(query.state ? { state: query.state } : {}),
    ...(q
      ? {
          OR: [
            { name: { contains: q, mode: 'insensitive' } },
            { shortName: { contains: q, mode: 'insensitive' } },
            { city: { contains: q, mode: 'insensitive' } },
          ],
        }
      : {}),
    ...(query.course
      ? { offerings: { some: { status: published, course: { OR: [{ slug: query.course }, { id: query.course }] } } } }
      : {}),
    ...(query.faculty ? { faculties: { some: { name: { contains: query.faculty, mode: 'insensitive' } } } } : {}),
  };
  const orderBy: Prisma.AdmInstitutionOrderByWithRelationInput[] =
    query.sort === 'state'
      ? [{ state: 'asc' }, { name: 'asc' }]
      : query.sort === 'courses'
        ? [{ offerings: { _count: 'desc' } }, { name: 'asc' }]
        : [{ name: 'asc' }];

  const [total, rows] = await Promise.all([
    prisma.admInstitution.count({ where }),
    prisma.admInstitution.findMany({
      where,
      orderBy,
      ...paginate(query.page, query.pageSize),
      select: {
        id: true,
        slug: true,
        name: true,
        shortName: true,
        type: true,
        ownership: true,
        state: true,
        city: true,
        logoUrl: true,
        isDemo: true,
        verification: true,
        reviewDueAt: true,
        website: true,
        _count: { select: { offerings: { where: { status: published } }, faculties: true } },
      },
    }),
  ]);
  if (q || query.course) recordEvent('INSTITUTION_SEARCH', { query: q ?? query.course ?? null, userId });

  const savedIds = userId
    ? new Set(
        (
          await prisma.admSavedInstitution.findMany({
            where: { userId, institutionId: { in: rows.map((row) => row.id) } },
            select: { institutionId: true },
          })
        ).map((entry) => entry.institutionId),
      )
    : new Set<string>();

  return {
    total,
    page: query.page,
    pageSize: query.pageSize,
    items: rows.map(({ _count, reviewDueAt, verification, ...row }) => ({
      ...row,
      verification: provenance({ verification, reviewDueAt, collectedAt: null, lastVerifiedAt: null, verificationNote: null }).verification,
      courseCount: _count.offerings,
      facultyCount: _count.faculties,
      saved: savedIds.has(row.id),
    })),
  };
}

export async function getInstitution(slug: string, userId?: string) {
  const institution = await prisma.admInstitution.findFirst({
    where: { slug, status: published },
    include: {
      source: sourceSelect,
      faculties: { orderBy: { name: 'asc' }, include: { departments: { orderBy: { name: 'asc' } } } },
      offerings: {
        where: { status: published },
        orderBy: { course: { name: 'asc' } },
        include: {
          course: { select: { id: true, slug: true, name: true, field: true, degree: true, durationYears: true } },
          faculty: { select: { id: true, name: true } },
          department: { select: { id: true, name: true } },
          requirements: { include: { session: true, source: sourceSelect } },
          source: sourceSelect,
        },
      },
      cutoffs: { include: { session: true, source: sourceSelect } },
      formulas: { include: { session: true, source: sourceSelect }, orderBy: { session: { startYear: 'desc' } } },
      facts: { include: { session: true, source: sourceSelect }, orderBy: [{ kind: 'asc' }, { sortOrder: 'asc' }] },
      announcements: {
        where: { status: published },
        orderBy: { publishedAt: 'desc' },
        take: 10,
        include: { session: true, source: sourceSelect },
      },
    },
  });
  if (!institution) throw new AppError(404, 'Institution not found');

  recordEvent('INSTITUTION_VIEW', { entityId: institution.id, userId });
  const [subjectName, session, nationalMinimums, saved] = await Promise.all([
    subjectNamer(),
    currentSession(),
    prisma.admCutoff.findMany({
      where: { kind: 'NATIONAL_MINIMUM', institutionId: null, institutionType: institution.type },
      include: { session: true, source: sourceSelect },
      orderBy: { session: { startYear: 'desc' } },
      take: 5,
    }),
    userId
      ? prisma.admSavedInstitution.findUnique({ where: { userId_institutionId: { userId, institutionId: institution.id } } })
      : null,
  ]);
  const year = session?.startYear ?? new Date().getFullYear();

  const offerings = institution.offerings.map((offering) => {
    const picked = requirementForSession(offering.requirements, year);
    const cutoffs = institution.cutoffs.filter((cutoff) => cutoff.offeringId === offering.id);
    return {
      id: offering.id,
      course: offering.course,
      faculty: offering.faculty,
      department: offering.department,
      degree: offering.degree ?? offering.course.degree,
      durationYears: offering.durationYears ?? offering.course.durationYears,
      description: offering.description,
      ...provenance(offering),
      requirement: picked ? serializeRequirement(picked.row, subjectName) : null,
      requirementFromEarlierSession: picked?.fromEarlier ?? false,
      requirementSessions: offering.requirements.map((requirement) => requirement.session.name).sort().reverse(),
      cutoffCount: cutoffs.length,
    };
  });

  const institutionCutoffs = institution.cutoffs.filter((cutoff) => !cutoff.offeringId).map(serializeCutoff);
  const allCutoffs = institution.cutoffs.map(serializeCutoff);
  const verificationRecords = [
    institution,
    ...institution.offerings,
    ...institution.offerings.flatMap((offering) => offering.requirements),
    ...institution.cutoffs,
    ...institution.formulas,
    ...institution.facts,
  ];
  const verified = verificationRecords.filter((record) => ['VERIFIED', 'OFFICIAL'].includes(provenance(record as never).verification)).length;

  return {
    id: institution.id,
    slug: institution.slug,
    name: institution.name,
    shortName: institution.shortName,
    type: institution.type,
    ownership: institution.ownership,
    state: institution.state,
    city: institution.city,
    description: institution.description,
    website: institution.website,
    admissionPortal: institution.admissionPortal,
    email: institution.email,
    phone: institution.phone,
    address: institution.address,
    logoUrl: institution.logoUrl,
    coverUrl: institution.coverUrl,
    yearFounded: institution.yearFounded,
    isDemo: institution.isDemo,
    updatedAt: institution.updatedAt,
    ...provenance(institution),
    saved: saved ? { notify: saved.notify } : null,
    faculties: institution.faculties.map((faculty) => ({
      id: faculty.id,
      name: faculty.name,
      description: faculty.description,
      departments: faculty.departments.map((department) => ({ id: department.id, name: department.name })),
      courseCount: offerings.filter((offering) => offering.faculty?.id === faculty.id).length,
    })),
    offerings,
    cutoffs: allCutoffs,
    institutionCutoffs,
    nationalMinimums: nationalMinimums.map(serializeCutoff),
    formulas: institution.formulas.map(serializeFormula),
    facts: institution.facts.map((fact) => ({
      id: fact.id,
      kind: fact.kind,
      title: fact.title,
      body: fact.body,
      amountMin: fact.amountMin,
      amountMax: fact.amountMax,
      eventDate: fact.eventDate,
      session: fact.session?.name ?? null,
      ...provenance(fact),
    })),
    announcements: institution.announcements.map((announcement) => ({
      id: announcement.id,
      kind: announcement.kind,
      title: announcement.title,
      body: announcement.body,
      eventDate: announcement.eventDate,
      deadline: announcement.deadline,
      publishedAt: announcement.publishedAt,
      session: announcement.session?.name ?? null,
      ...provenance(announcement),
    })),
    coverage: { records: verificationRecords.length, verified },
    currentSession: session ? { id: session.id, name: session.name } : null,
  };
}

/** Side-by-side facts for up to four institutions. */
export async function compareInstitutions(slugs: string[]) {
  const unique = Array.from(new Set(slugs)).slice(0, 4);
  if (unique.length < 2) throw new AppError(400, 'Choose at least two institutions to compare.');
  const rows = await prisma.admInstitution.findMany({
    where: { slug: { in: unique }, status: published },
    include: {
      _count: { select: { offerings: { where: { status: published } }, faculties: true } },
      cutoffs: { where: { offeringId: null }, include: { session: true, source: sourceSelect } },
      formulas: { include: { session: true, source: sourceSelect } },
      facts: { where: { kind: { in: ['FEES', 'ACCOMMODATION'] } }, include: { session: true, source: sourceSelect } },
      offerings: { where: { status: published }, select: { course: { select: { id: true, name: true, slug: true } } } },
    },
  });
  recordEvent('INSTITUTION_COMPARE', { query: unique.join(',') });
  const bySlug = new Map(rows.map((row) => [row.slug, row]));
  const courseSets = rows.map((row) => new Set(row.offerings.map((offering) => offering.course.id)));
  const shared = rows[0]?.offerings
    .map((offering) => offering.course)
    .filter((course) => courseSets.every((set) => set.has(course.id))) ?? [];

  return {
    sharedCourses: shared,
    institutions: unique
      .map((slug) => bySlug.get(slug))
      .filter((row): row is NonNullable<typeof row> => Boolean(row))
      .map((row) => {
        const latest = row.cutoffs
          .filter((cutoff) => cutoff.kind === 'INSTITUTION_MINIMUM')
          .sort((a, b) => b.session.startYear - a.session.startYear)[0];
        const formula = [...row.formulas].sort((a, b) => b.session.startYear - a.session.startYear)[0];
        return {
          id: row.id,
          slug: row.slug,
          name: row.name,
          shortName: row.shortName,
          type: row.type,
          ownership: row.ownership,
          state: row.state,
          city: row.city,
          logoUrl: row.logoUrl,
          website: row.website,
          admissionPortal: row.admissionPortal,
          isDemo: row.isDemo,
          ...provenance(row),
          courseCount: row._count.offerings,
          facultyCount: row._count.faculties,
          generalCutoff: latest ? serializeCutoff(latest) : null,
          formula: formula ? serializeFormula(formula) : null,
          fees: row.facts.map((fact) => ({
            id: fact.id,
            kind: fact.kind,
            title: fact.title,
            amountMin: fact.amountMin,
            amountMax: fact.amountMax,
            session: fact.session?.name ?? null,
            ...provenance(fact),
          })),
        };
      }),
  };
}

// ---------------------------------------------------------------------------
// Courses
// ---------------------------------------------------------------------------

export async function listCourses(query: { q?: string; field?: string; institution?: string; page: number; pageSize: number }, userId?: string) {
  const q = query.q?.trim();
  const where: Prisma.AdmCourseWhereInput = {
    offerings: { some: { ...liveOfferingWhere, ...(query.institution ? { institution: { slug: query.institution, status: published } } : {}) } },
    ...(query.field ? { field: query.field } : {}),
    ...(q
      ? {
          OR: [
            { name: { contains: q, mode: 'insensitive' } },
            { aliases: { has: q } },
            { field: { contains: q, mode: 'insensitive' } },
            { careers: { has: q } },
          ],
        }
      : {}),
  };
  const [total, rows] = await Promise.all([
    prisma.admCourse.count({ where }),
    prisma.admCourse.findMany({
      where,
      orderBy: { name: 'asc' },
      ...paginate(query.page, query.pageSize),
      include: { _count: { select: { offerings: { where: liveOfferingWhere } } } },
    }),
  ]);
  if (q) recordEvent('COURSE_SEARCH', { query: q, userId });
  const savedIds = userId
    ? new Set((await prisma.admSavedCourse.findMany({ where: { userId }, select: { courseId: true } })).map((entry) => entry.courseId))
    : new Set<string>();
  return {
    total,
    page: query.page,
    pageSize: query.pageSize,
    items: rows.map(({ _count, ...row }) => ({ ...row, institutionCount: _count.offerings, saved: savedIds.has(row.id) })),
  };
}

/** A course with every institution that offers it and each one's requirements. */
export async function getCourse(slug: string, userId?: string) {
  const course = await prisma.admCourse.findUnique({
    where: { slug },
    include: {
      offerings: {
        where: liveOfferingWhere,
        include: {
          institution: { select: { id: true, slug: true, name: true, shortName: true, state: true, city: true, type: true, ownership: true, isDemo: true, logoUrl: true } },
          faculty: { select: { name: true } },
          department: { select: { name: true } },
          requirements: { include: { session: true, source: sourceSelect } },
          cutoffs: { include: { session: true, source: sourceSelect } },
        },
        orderBy: { institution: { name: 'asc' } },
      },
    },
  });
  if (!course || course.offerings.length === 0) throw new AppError(404, 'Course not found');
  recordEvent('COURSE_VIEW', { entityId: course.id, userId });
  const [subjectName, session, saved, shortlist] = await Promise.all([
    subjectNamer(),
    currentSession(),
    userId ? prisma.admSavedCourse.findUnique({ where: { userId_courseId: { userId, courseId: course.id } } }) : null,
    userId ? prisma.admShortlist.findMany({ where: { userId, offeringId: { in: course.offerings.map((offering) => offering.id) } }, select: { offeringId: true } }) : [],
  ]);
  const year = session?.startYear ?? new Date().getFullYear();
  const shortlisted = new Set(shortlist.map((entry) => entry.offeringId));

  return {
    id: course.id,
    slug: course.slug,
    name: course.name,
    field: course.field,
    description: course.description,
    degree: course.degree,
    durationYears: course.durationYears,
    careers: course.careers,
    aliases: course.aliases,
    saved: Boolean(saved),
    currentSession: session ? { id: session.id, name: session.name } : null,
    offerings: course.offerings.map((offering) => {
      const picked = requirementForSession(offering.requirements, year);
      const competitive = offering.cutoffs
        .filter((cutoff) => ['DEPARTMENTAL', 'MERIT', 'ADMITTED_LOWEST'].includes(cutoff.kind))
        .sort((a, b) => b.session.startYear - a.session.startYear)[0];
      return {
        id: offering.id,
        institution: offering.institution,
        faculty: offering.faculty?.name ?? null,
        department: offering.department?.name ?? null,
        degree: offering.degree ?? course.degree,
        durationYears: offering.durationYears ?? course.durationYears,
        ...provenance(offering),
        requirement: picked ? serializeRequirement(picked.row, subjectName) : null,
        requirementFromEarlierSession: picked?.fromEarlier ?? false,
        latestBenchmark: competitive ? serializeCutoff(competitive) : null,
        shortlisted: shortlisted.has(offering.id),
      };
    }),
  };
}

/** One course at one institution, with its full requirement and cut-off history. */
export async function getOffering(id: string, userId?: string) {
  const offering = await prisma.admOffering.findFirst({
    where: { id, ...liveOfferingWhere },
    include: {
      institution: { select: { id: true, slug: true, name: true, shortName: true, state: true, city: true, type: true, ownership: true, isDemo: true, website: true, admissionPortal: true } },
      course: true,
      faculty: { select: { name: true } },
      department: { select: { name: true } },
      source: sourceSelect,
      requirements: { include: { session: true, source: sourceSelect }, orderBy: { session: { startYear: 'desc' } } },
      cutoffs: { include: { session: true, source: sourceSelect }, orderBy: { session: { startYear: 'asc' } } },
    },
  });
  if (!offering) throw new AppError(404, 'Course not found');
  const [subjectName, institutionCutoffs, national, formulas, facts, shortlisted] = await Promise.all([
    subjectNamer(),
    prisma.admCutoff.findMany({
      where: { institutionId: offering.institutionId, offeringId: null },
      include: { session: true, source: sourceSelect },
      orderBy: { session: { startYear: 'asc' } },
    }),
    prisma.admCutoff.findMany({
      where: { kind: 'NATIONAL_MINIMUM', institutionId: null, institutionType: offering.institution.type },
      include: { session: true, source: sourceSelect },
      orderBy: { session: { startYear: 'asc' } },
    }),
    prisma.admFormula.findMany({
      where: { institutionId: offering.institutionId, OR: [{ offeringIds: { isEmpty: true } }, { offeringIds: { has: offering.id } }] },
      include: { session: true, source: sourceSelect },
      orderBy: { session: { startYear: 'desc' } },
    }),
    prisma.admFact.findMany({
      where: { institutionId: offering.institutionId, kind: { in: ['POST_UTME', 'DIRECT_ENTRY', 'APPLICATION_PROCEDURE'] } },
      include: { session: true, source: sourceSelect },
    }),
    userId ? prisma.admShortlist.findUnique({ where: { userId_offeringId: { userId, offeringId: offering.id } } }) : null,
  ]);
  return {
    id: offering.id,
    institution: offering.institution,
    course: offering.course,
    faculty: offering.faculty?.name ?? null,
    department: offering.department?.name ?? null,
    degree: offering.degree ?? offering.course.degree,
    durationYears: offering.durationYears ?? offering.course.durationYears,
    description: offering.description ?? offering.course.description,
    ...provenance(offering),
    shortlisted: Boolean(shortlisted),
    requirements: offering.requirements.map((row) => serializeRequirement(row, subjectName)),
    cutoffs: offering.cutoffs.map(serializeCutoff),
    institutionCutoffs: institutionCutoffs.map(serializeCutoff),
    nationalMinimums: national.map(serializeCutoff),
    formulas: formulas.map(serializeFormula),
    facts: facts.map((fact) => ({ id: fact.id, kind: fact.kind, title: fact.title, body: fact.body, session: fact.session?.name ?? null, ...provenance(fact) })),
  };
}

/** Cut-off history for an institution, optionally one course, grouped for charts. */
export async function getCutoffHistory(query: { institution: string; course?: string }) {
  const institution = await prisma.admInstitution.findFirst({
    where: { slug: query.institution, status: published },
    select: { id: true, slug: true, name: true, type: true, isDemo: true },
  });
  if (!institution) throw new AppError(404, 'Institution not found');
  const offering = query.course
    ? await prisma.admOffering.findFirst({
        where: { institutionId: institution.id, course: { slug: query.course }, status: published },
        select: { id: true, course: { select: { id: true, slug: true, name: true } } },
      })
    : null;
  if (query.course && !offering) throw new AppError(404, 'This institution does not offer that course on our records.');

  const rows = await prisma.admCutoff.findMany({
    where: {
      OR: [
        { institutionId: institution.id, offeringId: offering ? offering.id : null },
        ...(offering ? [{ institutionId: institution.id, offeringId: null }] : []),
        { kind: 'NATIONAL_MINIMUM', institutionId: null, institutionType: institution.type },
      ],
    },
    include: { session: true, source: sourceSelect },
    orderBy: [{ session: { startYear: 'asc' } }, { kind: 'asc' }],
  });
  const formulas = await prisma.admFormula.findMany({
    where: {
      institutionId: institution.id,
      ...(offering ? { OR: [{ offeringIds: { isEmpty: true } }, { offeringIds: { has: offering.id } }] } : {}),
    },
    include: { session: true, source: sourceSelect },
    orderBy: { session: { startYear: 'desc' } },
  });
  recordEvent('CUTOFF_VIEW', { entityId: offering?.id ?? institution.id });

  const cutoffs = rows.map(serializeCutoff);
  const seriesKeys = Array.from(new Set(cutoffs.map((cutoff) => `${cutoff.kind}|${cutoff.scoreType}|${cutoff.label ?? ''}`)));
  return {
    institution,
    course: offering?.course ?? null,
    offeringId: offering?.id ?? null,
    cutoffs,
    series: seriesKeys.map((key) => {
      const [kind, scoreType, label] = key.split('|');
      return {
        kind,
        scoreType,
        label: label || null,
        points: cutoffs
          .filter((cutoff) => cutoff.kind === kind && cutoff.scoreType === scoreType && (cutoff.label ?? '') === label)
          .map((cutoff) => ({ session: cutoff.session.name, startYear: cutoff.session.startYear, value: cutoff.value, verification: cutoff.verification })),
      };
    }),
    formulas: formulas.map(serializeFormula),
  };
}

export async function listAnnouncements(query: { institution?: string; page: number; pageSize: number }) {
  const where: Prisma.AdmAnnouncementWhereInput = {
    status: published,
    institution: { status: published, ...(query.institution ? { slug: query.institution } : {}) },
  };
  const [total, rows] = await Promise.all([
    prisma.admAnnouncement.count({ where }),
    prisma.admAnnouncement.findMany({
      where,
      orderBy: { publishedAt: 'desc' },
      ...paginate(query.page, query.pageSize),
      include: { institution: { select: { slug: true, name: true, isDemo: true } }, session: true, source: sourceSelect },
    }),
  ]);
  return {
    total,
    items: rows.map((row) => ({
      id: row.id,
      kind: row.kind,
      title: row.title,
      body: row.body,
      eventDate: row.eventDate,
      deadline: row.deadline,
      publishedAt: row.publishedAt,
      institution: row.institution,
      session: row.session?.name ?? null,
      ...provenance(row),
    })),
  };
}

/** Courses and institutions matching a short query, for search boxes. */
export async function quickSearch(q: string) {
  const term = q.trim();
  if (term.length < 2) return { institutions: [], courses: [] };
  const [institutions, courses] = await Promise.all([
    prisma.admInstitution.findMany({
      where: {
        status: published,
        OR: [{ name: { contains: term, mode: 'insensitive' } }, { shortName: { contains: term, mode: 'insensitive' } }],
      },
      select: { id: true, slug: true, name: true, shortName: true, state: true, type: true, isDemo: true },
      take: 8,
      orderBy: { name: 'asc' },
    }),
    prisma.admCourse.findMany({
      where: { offerings: { some: liveOfferingWhere }, OR: [{ name: { contains: term, mode: 'insensitive' } }, { aliases: { has: term } }] },
      select: { id: true, slug: true, name: true, field: true },
      take: 8,
      orderBy: { name: 'asc' },
    }),
  ]);
  return { institutions, courses };
}

/** Courses at one institution, for pickers (eligibility checker, shortlist). */
export async function listOfferingsForPicker(institutionSlug: string) {
  const rows = await prisma.admOffering.findMany({
    where: { ...liveOfferingWhere, institution: { slug: institutionSlug, status: published } },
    select: { id: true, course: { select: { id: true, name: true, slug: true } }, _count: { select: { requirements: true } } },
    orderBy: { course: { name: 'asc' } },
  });
  return rows.map((row) => ({ id: row.id, course: row.course, hasRequirements: row._count.requirements > 0 }));
}
