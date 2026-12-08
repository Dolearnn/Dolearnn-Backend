import { AdmPublishStatus, type AdmVerification, type Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import type { FormulaInput } from './engine/aggregate';
import { isTrusted, type UtmeMinimum } from './engine/eligibility';
import type { CutoffInput, ExamBody, RequirementInput, StudentAcademics } from './engine/types';
import { parseComponents, parseOlevelRules, parseRounding, parseUtmeRules } from './schemas';
import { effectiveVerification, getSessions, sourceRef, sourceSelect, toNumber } from './shared';

/*
 * Loads database records into the plain shapes the engine uses. Every
 * verification status passes through effectiveVerification(), so a record
 * past its review date is treated as outdated everywhere.
 */

// ---------------------------------------------------------------------------
// The learner
// ---------------------------------------------------------------------------

export const profileInclude = {
  utme: { include: { scores: true }, orderBy: { examYear: 'desc' } },
  sittings: { include: { grades: true }, orderBy: [{ examYear: 'desc' }, { createdAt: 'asc' }] },
  postUtme: {
    include: { session: true, institution: { select: { id: true, name: true, slug: true } } },
    orderBy: { createdAt: 'desc' },
  },
} satisfies Prisma.AdmProfileInclude;

export type LoadedProfile = Prisma.AdmProfileGetPayload<{ include: typeof profileInclude }>;

export function loadProfile(userId: string) {
  return prisma.admProfile.findUnique({ where: { userId }, include: profileInclude });
}

export function toAcademics(profile: LoadedProfile | null): StudentAcademics {
  if (!profile) return { utme: [], sittings: [], postUtme: [] };
  return {
    utme: profile.utme.map((result) => ({
      examYear: result.examYear,
      total: result.total,
      scores: result.scores.map((score) => ({ subjectCode: score.subjectCode, score: score.score })),
    })),
    sittings: profile.sittings.map((sitting) => ({
      id: sitting.id,
      body: sitting.body as ExamBody,
      examYear: sitting.examYear,
      examSeries: sitting.examSeries,
      status: sitting.status,
      grades: sitting.grades.map((grade) => ({ subjectCode: grade.subjectCode, grade: grade.grade })),
    })),
    postUtme: profile.postUtme.map((result) => ({
      institutionId: result.institutionId,
      sessionStartYear: result.session?.startYear ?? null,
      score: toNumber(result.score) ?? 0,
      maxScore: result.maxScore,
    })),
  };
}

/**
 * The session a learner is aiming at: the one their latest UTME was written
 * for, else the current admission session.
 */
export async function targetSessionFor(academics: StudentAcademics, sessionId?: string | null) {
  const sessions = await getSessions();
  if (sessionId) {
    const chosen = sessions.find((session) => session.id === sessionId);
    if (chosen) return chosen;
  }
  const latestUtme = [...academics.utme].sort((a, b) => b.examYear - a.examYear)[0];
  if (latestUtme) {
    const match = sessions.find((session) => session.startYear === latestUtme.examYear);
    if (match) return match;
  }
  return sessions.find((session) => session.isCurrent) ?? sessions[0] ?? null;
}

// ---------------------------------------------------------------------------
// Courses at institutions, with everything the engine needs
// ---------------------------------------------------------------------------

export const offeringInclude = {
  institution: {
    select: { id: true, slug: true, name: true, shortName: true, state: true, city: true, type: true, ownership: true, isDemo: true, status: true },
  },
  course: { select: { id: true, slug: true, name: true, field: true } },
  requirements: { include: { session: true, source: sourceSelect } },
  cutoffs: { include: { session: true, source: sourceSelect } },
} satisfies Prisma.AdmOfferingInclude;

export type LoadedOffering = Prisma.AdmOfferingGetPayload<{ include: typeof offeringInclude }>;

/** Published courses at published institutions. */
export const liveOfferingWhere: Prisma.AdmOfferingWhereInput = {
  status: AdmPublishStatus.PUBLISHED,
  institution: { status: AdmPublishStatus.PUBLISHED },
};

type RequirementRow = LoadedOffering['requirements'][number];

/** The requirement for a session, or the latest earlier one. */
export function requirementForSession(requirements: RequirementRow[], startYear: number) {
  const exact = requirements.find((requirement) => requirement.session.startYear === startYear);
  if (exact) return { row: exact, fromEarlier: false };
  const earlier = requirements
    .filter((requirement) => requirement.session.startYear < startYear)
    .sort((a, b) => b.session.startYear - a.session.startYear)[0];
  return earlier ? { row: earlier, fromEarlier: true } : null;
}

export function toRequirementInput(row: RequirementRow): RequirementInput {
  return {
    id: row.id,
    sessionName: row.session.name,
    sessionStartYear: row.session.startYear,
    minUtmeScore: row.minUtmeScore,
    utmeRules: parseUtmeRules(row.utmeRules),
    olevelRules: parseOlevelRules(row.olevelRules),
    olevelMinCredits: row.olevelMinCredits,
    olevelMaxSittings: row.olevelMaxSittings,
    acceptedBodies: row.acceptedBodies as ExamBody[],
    postUtmeRequired: row.postUtmeRequired,
    postUtmeMinScore: toNumber(row.postUtmeMinScore),
    postUtmeMaxScore: row.postUtmeMaxScore,
    otherConditions: row.otherConditions,
    verification: effectiveVerification(row),
    source: sourceRef(row.source),
  };
}

type CutoffRow = Prisma.AdmCutoffGetPayload<{ include: { session: true; source: typeof sourceSelect } }>;

export function toCutoffInput(row: CutoffRow): CutoffInput {
  return {
    kind: row.kind,
    scoreType: row.scoreType,
    value: toNumber(row.value) ?? 0,
    maxScore: row.maxScore,
    sessionName: row.session.name,
    sessionStartYear: row.session.startYear,
    verification: effectiveVerification(row),
    label: row.label,
    source: sourceRef(row.source),
  };
}

/**
 * Institution-wide minimums and JAMB national minimums, for the institutions
 * and types given. Loaded once per batch of offerings.
 */
export async function loadMinimums(institutionIds: string[], types: string[]) {
  const rows = await prisma.admCutoff.findMany({
    where: {
      OR: [
        { kind: 'INSTITUTION_MINIMUM', offeringId: null, institutionId: { in: institutionIds } },
        { kind: 'NATIONAL_MINIMUM', institutionId: null, institutionType: { in: types as never[] } },
      ],
      scoreType: 'UTME',
    },
    include: { session: true, source: sourceSelect },
  });
  return rows;
}

/**
 * The UTME minimum for a course: the course's own figure from its
 * requirement, else the institution's verified general cut-off, else JAMB's
 * verified national minimum for that type of institution.
 */
export function resolveUtmeMinimum(
  requirement: RequirementInput | null,
  offering: { institution: { id: string; type: string } },
  minimums: CutoffRow[],
  startYear: number,
): UtmeMinimum | null {
  if (requirement?.minUtmeScore !== null && requirement?.minUtmeScore !== undefined) {
    return {
      value: requirement.minUtmeScore,
      level: 'COURSE',
      sessionName: requirement.sessionName,
      verification: requirement.verification,
      label: `course minimum, ${requirement.sessionName}`,
    };
  }
  const pick = (rows: CutoffRow[]) =>
    rows
      .filter((row) => row.session.startYear <= startYear && isTrusted(effectiveVerification(row)))
      .sort((a, b) => b.session.startYear - a.session.startYear)[0];
  const institution = pick(minimums.filter((row) => row.kind === 'INSTITUTION_MINIMUM' && row.institutionId === offering.institution.id));
  if (institution) {
    return {
      value: toNumber(institution.value) ?? 0,
      level: 'INSTITUTION',
      sessionName: institution.session.name,
      verification: effectiveVerification(institution),
      label: `institution's general cut-off, ${institution.session.name}`,
    };
  }
  const national = pick(minimums.filter((row) => row.kind === 'NATIONAL_MINIMUM' && row.institutionType === offering.institution.type));
  if (national) {
    return {
      value: toNumber(national.value) ?? 0,
      level: 'NATIONAL',
      sessionName: national.session.name,
      verification: effectiveVerification(national),
      label: `JAMB national minimum, ${national.session.name}`,
    };
  }
  return null;
}

type FormulaRow = Prisma.AdmFormulaGetPayload<{ include: { session: true } }>;

export function toFormulaInput(row: FormulaRow): FormulaInput & { verification: AdmVerification; sessionName: string; id: string } {
  return {
    id: row.id,
    name: row.name,
    maxScore: toNumber(row.maxScore) ?? 100,
    components: parseComponents(row.components),
    rounding: parseRounding(row.rounding),
    verification: effectiveVerification(row),
    sessionName: row.session.name,
  };
}

/** The formula an institution used for a course: same session if possible, else the latest earlier. */
export function formulaFor(formulas: FormulaRow[], offeringId: string, startYear: number) {
  const applicable = formulas.filter((formula) => formula.offeringIds.length === 0 || formula.offeringIds.includes(offeringId));
  const specificFirst = (a: FormulaRow, b: FormulaRow) => b.offeringIds.length - a.offeringIds.length;
  const exact = applicable.filter((formula) => formula.session.startYear === startYear).sort(specificFirst)[0];
  if (exact) return exact;
  return applicable
    .filter((formula) => formula.session.startYear < startYear)
    .sort((a, b) => b.session.startYear - a.session.startYear || specificFirst(a, b))[0] ?? null;
}

export function loadFormulas(institutionIds: string[]) {
  return prisma.admFormula.findMany({ where: { institutionId: { in: institutionIds } }, include: { session: true } });
}
