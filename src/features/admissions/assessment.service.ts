import { AdmPublishStatus, type Prisma } from '@prisma/client';
import { AppError } from '../../lib/http';
import { prisma } from '../../lib/prisma';
import { computeAggregate, type AggregateInputs } from './engine/aggregate';
import { evaluateEligibility, type EligibilityResult } from './engine/eligibility';
import { combineGrades } from './engine/olevel';
import { buildRecommendations, ENGINE_VERSION, pickBenchmark, type Candidate, type Preferences } from './engine/recommend';
import type { StudentAcademics } from './engine/types';
import {
  formulaFor,
  liveOfferingWhere,
  loadFormulas,
  loadMinimums,
  loadProfile,
  offeringInclude,
  requirementForSession,
  resolveUtmeMinimum,
  targetSessionFor,
  toAcademics,
  toCutoffInput,
  toFormulaInput,
  toRequirementInput,
  type LoadedOffering,
} from './data';
import { effectiveVerification, recordEvent, subjectNamer } from './shared';

/*
 * Runs the deterministic engine over database records: eligibility for one
 * course, recommendations across many. Reports are stored with the inputs
 * that produced them, so a learner can look back at an old report.
 */

// Recommendation candidates: enough to cover the learner's choices without
// loading the whole catalogue on every run.
const MAX_CANDIDATES = 600;

type Session = { id: string; name: string; startYear: number };

async function evaluateOfferings(offerings: LoadedOffering[], academics: StudentAcademics, session: Session) {
  const institutionIds = Array.from(new Set(offerings.map((offering) => offering.institution.id)));
  const types = Array.from(new Set(offerings.map((offering) => offering.institution.type)));
  const [minimums, formulas, subjectName] = await Promise.all([
    loadMinimums(institutionIds, types),
    loadFormulas(institutionIds),
    subjectNamer(),
  ]);

  return offerings.map((offering) => {
    const picked = requirementForSession(offering.requirements, session.startYear);
    const requirement = picked ? toRequirementInput(picked.row) : null;
    const utmeMinimum = resolveUtmeMinimum(requirement, offering, minimums, session.startYear);
    const eligibility = evaluateEligibility({
      requirement,
      student: academics,
      institutionId: offering.institution.id,
      utmeMinimum,
      requirementFromEarlierSession: picked?.fromEarlier ?? false,
      targetSessionName: session.name,
      subjectName,
    });
    const cutoffs = offering.cutoffs.map(toCutoffInput);
    const benchmark = pickBenchmark(cutoffs, true);
    const own = formulas.filter((formula) => formula.institutionId === offering.institution.id);
    // Aggregate cut-offs are compared with the formula of the year they come from.
    const benchmarkRow = formulaFor(own, offering.id, benchmark?.sessionStartYear ?? session.startYear);
    // The learner's own aggregate uses the formula for the session they are applying to.
    const targetRow = formulaFor(own, offering.id, session.startYear);
    const formula = benchmarkRow ? toFormulaInput(benchmarkRow) : null;
    const targetFormula = targetRow ? toFormulaInput(targetRow) : null;
    return { offering, requirement, picked, utmeMinimum, eligibility, cutoffs, formula, targetFormula };
  });
}

function aggregateInputs(eligibility: EligibilityResult): AggregateInputs {
  return {
    utmeTotal: eligibility.utmeUsed?.total ?? null,
    postUtme: eligibility.postUtmeUsed
      ? { score: eligibility.postUtmeUsed.score, maxScore: eligibility.postUtmeUsed.maxScore }
      : null,
    olevelGrades: eligibility.olevelUsed?.grades ?? null,
  };
}

// ---------------------------------------------------------------------------
// Eligibility
// ---------------------------------------------------------------------------

export async function checkEligibility(userId: string, input: { offeringId: string; sessionId?: string | null; save?: boolean }) {
  const offering = await prisma.admOffering.findFirst({
    where: { id: input.offeringId, ...liveOfferingWhere },
    include: offeringInclude,
  });
  if (!offering) throw new AppError(404, 'Course not found');

  const profile = await loadProfile(userId);
  const academics = toAcademics(profile);
  const session = await targetSessionFor(academics, input.sessionId);
  if (!session) throw new AppError(503, 'No academic sessions are set up yet.');

  const [evaluated] = await evaluateOfferings([offering], academics, session);
  const { eligibility, requirement, targetFormula: formula } = evaluated;
  const aggregate =
    formula && formula.components.length > 0
      ? { formula: { id: formula.id, name: formula.name, sessionName: formula.sessionName, verification: formula.verification }, ...computeAggregate(formula, aggregateInputs(eligibility)) }
      : null;

  const result = {
    offering: {
      id: offering.id,
      institution: offering.institution,
      course: offering.course,
    },
    session: { id: session.id, name: session.name },
    requirementSession: requirement?.sessionName ?? null,
    requirementVerification: requirement?.verification ?? null,
    requirementSource: requirement?.source ?? null,
    outcome: eligibility.outcome,
    provisionalOutcome: eligibility.provisionalOutcome,
    summary: eligibility.summary,
    checks: eligibility.checks,
    utmeMinimum: evaluated.utmeMinimum,
    aggregate,
    olevelUsed: eligibility.olevelUsed
      ? { sittingIds: eligibility.olevelUsed.sittingIds, grades: eligibility.olevelUsed.grades }
      : null,
    isDemo: offering.institution.isDemo,
  };

  if (input.save === false) return { id: null, createdAt: new Date(), ...result };

  const report = await prisma.admEligibilityReport.create({
    data: {
      userId,
      offeringId: offering.id,
      sessionId: session.id,
      outcome: eligibility.outcome,
      provisionalOutcome: eligibility.provisionalOutcome,
      checks: eligibility.checks as unknown as Prisma.InputJsonValue,
      aggregate: (aggregate ?? undefined) as unknown as Prisma.InputJsonValue | undefined,
      inputs: { academics, requirement, utmeMinimum: evaluated.utmeMinimum, summary: eligibility.summary, requirementSource: requirement?.source ?? null } as unknown as Prisma.InputJsonValue,
      requirementVerification: requirement?.verification ?? null,
    },
  });
  return { id: report.id, createdAt: report.createdAt, ...result };
}

export async function listEligibilityReports(userId: string) {
  const reports = await prisma.admEligibilityReport.findMany({
    where: { userId },
    orderBy: { createdAt: 'desc' },
    take: 50,
    include: {
      offering: { include: { institution: { select: { name: true, slug: true, isDemo: true } }, course: { select: { name: true, slug: true } } } },
      session: true,
    },
  });
  return reports.map((report) => ({
    id: report.id,
    createdAt: report.createdAt,
    outcome: report.outcome,
    provisionalOutcome: report.provisionalOutcome,
    session: report.session?.name ?? null,
    offeringId: report.offeringId,
    institution: report.offering.institution,
    course: report.offering.course,
  }));
}

export async function getEligibilityReport(userId: string, id: string) {
  const report = await prisma.admEligibilityReport.findFirst({
    where: { id, userId },
    include: {
      offering: {
        include: {
          institution: { select: { id: true, slug: true, name: true, shortName: true, state: true, city: true, type: true, ownership: true, isDemo: true, status: true } },
          course: { select: { id: true, slug: true, name: true, field: true } },
        },
      },
      session: true,
    },
  });
  if (!report) throw new AppError(404, 'Report not found');
  const inputs = report.inputs as Record<string, unknown>;
  return {
    id: report.id,
    createdAt: report.createdAt,
    offering: { id: report.offeringId, institution: report.offering.institution, course: report.offering.course },
    session: report.session ? { id: report.session.id, name: report.session.name } : null,
    outcome: report.outcome,
    provisionalOutcome: report.provisionalOutcome,
    summary: (inputs.summary as string) ?? '',
    checks: report.checks,
    aggregate: report.aggregate,
    requirementVerification: report.requirementVerification,
    requirementSession: (inputs.requirement as { sessionName?: string } | null)?.sessionName ?? null,
    requirementSource: inputs.requirementSource ?? null,
    utmeMinimum: inputs.utmeMinimum ?? null,
    isDemo: report.offering.institution.isDemo,
  };
}

export async function deleteEligibilityReport(userId: string, id: string) {
  const { count } = await prisma.admEligibilityReport.deleteMany({ where: { id, userId } });
  if (count === 0) throw new AppError(404, 'Report not found');
}

// ---------------------------------------------------------------------------
// Recommendations
// ---------------------------------------------------------------------------

async function preferencesFor(userId: string, profile: Awaited<ReturnType<typeof loadProfile>>): Promise<Preferences> {
  const [saved, shortlist, savedCourses] = await Promise.all([
    prisma.admSavedInstitution.findMany({ where: { userId }, select: { institutionId: true } }),
    prisma.admShortlist.findMany({ where: { userId }, select: { offering: { select: { institutionId: true, courseId: true } } } }),
    prisma.admSavedCourse.findMany({ where: { userId }, select: { courseId: true } }),
  ]);
  const courseIds = Array.from(
    new Set([
      ...(profile?.preferredCourseIds ?? []),
      ...savedCourses.map((entry) => entry.courseId),
      ...shortlist.map((entry) => entry.offering.courseId),
    ]),
  );
  const courses = courseIds.length
    ? await prisma.admCourse.findMany({ where: { id: { in: courseIds } }, select: { field: true } })
    : [];
  return {
    courseIds,
    relatedFields: Array.from(new Set(courses.map((course) => course.field))),
    institutionIds: Array.from(new Set([...saved.map((entry) => entry.institutionId), ...shortlist.map((entry) => entry.offering.institutionId)])),
    states: profile?.preferredStates ?? [],
    types: profile?.preferredTypes ?? [],
    ownership: profile?.preferredOwnership ?? [],
  };
}

export async function generateRecommendations(userId: string) {
  const profile = await loadProfile(userId);
  if (!profile) throw new AppError(409, 'Create your academic profile first.');
  const academics = toAcademics(profile);
  const session = await targetSessionFor(academics);
  if (!session) throw new AppError(503, 'No academic sessions are set up yet.');
  const prefs = await preferencesFor(userId, profile);

  // Courses the learner chose and related ones first; with no choices, everything
  // that has requirement data.
  const where: Prisma.AdmOfferingWhereInput = {
    ...liveOfferingWhere,
    requirements: { some: {} },
    ...(prefs.courseIds.length || prefs.relatedFields.length || prefs.institutionIds.length
      ? {
          OR: [
            { courseId: { in: prefs.courseIds } },
            { course: { field: { in: prefs.relatedFields } } },
            { institutionId: { in: prefs.institutionIds } },
          ],
        }
      : {}),
  };
  const offerings = await prisma.admOffering.findMany({ where, include: offeringInclude, take: MAX_CANDIDATES });
  const evaluated = await evaluateOfferings(offerings, academics, session);
  const candidates: Candidate[] = evaluated.map((entry) => ({
    offeringId: entry.offering.id,
    institution: {
      id: entry.offering.institution.id,
      slug: entry.offering.institution.slug,
      name: entry.offering.institution.name,
      shortName: entry.offering.institution.shortName,
      state: entry.offering.institution.state,
      city: entry.offering.institution.city,
      type: entry.offering.institution.type,
      ownership: entry.offering.institution.ownership,
      isDemo: entry.offering.institution.isDemo,
    },
    course: entry.offering.course,
    eligibility: entry.eligibility,
    requirementVerification: entry.requirement?.verification ?? null,
    requirementSession: entry.requirement?.sessionName ?? null,
    cutoffs: entry.cutoffs,
    formula: entry.formula,
  }));

  const subjectName = await subjectNamer();
  const report = buildRecommendations(candidates, academics, prefs, subjectName);
  const summary = {
    session: { id: session.id, name: session.name },
    counts: report.counts,
    strengths: report.strengths,
    weaknesses: report.weaknesses,
    profileGaps: report.profileGaps,
    courses: report.courses,
    thresholds: report.thresholds,
    tierCounts: {
      COMPETITIVE: report.tiers.COMPETITIVE.length,
      REACH: report.tiers.REACH.length,
      ALTERNATIVE: report.tiers.ALTERNATIVE.length,
    },
  };
  const items = { tiers: report.tiers, unassessed: report.unassessed, notEligible: report.notEligible };
  const saved = await prisma.admRecommendationReport.create({
    data: {
      userId,
      engineVersion: ENGINE_VERSION,
      summary: summary as unknown as Prisma.InputJsonValue,
      items: items as unknown as Prisma.InputJsonValue,
    },
  });
  recordEvent('RECOMMENDATIONS', { userId });
  return { id: saved.id, createdAt: saved.createdAt, engineVersion: ENGINE_VERSION, ...summary, ...items };
}

export async function getLatestRecommendations(userId: string) {
  const report = await prisma.admRecommendationReport.findFirst({ where: { userId }, orderBy: { createdAt: 'desc' } });
  if (!report) return null;
  return {
    id: report.id,
    createdAt: report.createdAt,
    engineVersion: report.engineVersion,
    ...(report.summary as Record<string, unknown>),
    ...(report.items as Record<string, unknown>),
  };
}

export async function listRecommendationReports(userId: string) {
  const reports = await prisma.admRecommendationReport.findMany({
    where: { userId },
    orderBy: { createdAt: 'desc' },
    take: 20,
    select: { id: true, createdAt: true, summary: true },
  });
  return reports.map((report) => ({
    id: report.id,
    createdAt: report.createdAt,
    tierCounts: (report.summary as { tierCounts?: unknown }).tierCounts ?? null,
    session: (report.summary as { session?: unknown }).session ?? null,
  }));
}

export async function getRecommendationReport(userId: string, id: string) {
  const report = await prisma.admRecommendationReport.findFirst({ where: { id, userId } });
  if (!report) throw new AppError(404, 'Report not found');
  return {
    id: report.id,
    createdAt: report.createdAt,
    engineVersion: report.engineVersion,
    ...(report.summary as Record<string, unknown>),
    ...(report.items as Record<string, unknown>),
  };
}

// ---------------------------------------------------------------------------
// Aggregate calculator (public; uses the learner's own grades when asked)
// ---------------------------------------------------------------------------

export async function calculateAggregate(input: {
  formulaId: string;
  utmeTotal?: number | null;
  postUtme?: { score: number; maxScore: number } | null;
  olevelGrades?: Record<string, string> | null;
}) {
  const row = await prisma.admFormula.findFirst({
    where: { id: input.formulaId, institution: { status: AdmPublishStatus.PUBLISHED } },
    include: { session: true, institution: { select: { name: true, slug: true, isDemo: true } }, source: { select: { title: true, url: true, sourceType: true, accessedAt: true } } },
  });
  if (!row) throw new AppError(404, 'Formula not found');
  const formula = toFormulaInput(row);
  const result = computeAggregate(formula, {
    utmeTotal: input.utmeTotal ?? null,
    postUtme: input.postUtme ?? null,
    olevelGrades: input.olevelGrades ?? null,
  });
  recordEvent('AGGREGATE_CALCULATED', { entityId: row.id });
  return {
    formula: {
      id: row.id,
      name: row.name,
      session: row.session.name,
      institution: row.institution,
      explanation: row.explanation,
      verification: effectiveVerification(row),
      source: row.source ? { ...row.source, accessedAt: row.source.accessedAt.toISOString() } : null,
    },
    ...result,
  };
}

/** The learner's best O'Level grades (all released sittings), for prefilling the calculator. */
export async function myBestGrades(userId: string) {
  const profile = await loadProfile(userId);
  const academics = toAcademics(profile);
  const latestUtme = [...academics.utme].sort((a, b) => b.examYear - a.examYear)[0] ?? null;
  return {
    utmeTotal: latestUtme?.total ?? null,
    olevelGrades: combineGrades(academics.sittings.filter((sitting) => sitting.status === 'RELEASED')),
    postUtme: academics.postUtme,
  };
}
