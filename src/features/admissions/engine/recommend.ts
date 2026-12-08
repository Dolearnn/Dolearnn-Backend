import { computeAggregate, postUtmeNeeded, type FormulaInput } from './aggregate';
import { gradeRank } from './grades';
import { isTrusted, type EligibilityResult } from './eligibility';
import type { CutoffInput, StudentAcademics, Verification } from './types';

/*
 * Recommendations. Each candidate course has already been through the
 * eligibility checker; here eligible ones are compared with the most recent
 * VERIFIED competitive benchmark (departmental, merit or lowest admitted
 * score) for that course:
 *
 *   COMPETITIVE  the learner's comparable score is at or above the benchmark
 *                (or, before Post-UTME, they would need at most half marks
 *                in it to reach the benchmark aggregate)
 *   REACH        below the benchmark but close: within 20 UTME marks, 5% of
 *                an aggregate's maximum or 10% of a Post-UTME maximum (or,
 *                before Post-UTME, reaching it needs more than half marks)
 *   ALTERNATIVE  eligible, but no verified benchmark to compare with
 *
 * Further below a benchmark, the course is left out and counted. Unverified
 * benchmarks are shown for context only and never decide a group. There are
 * no admission probabilities: the data needed to estimate one honestly
 * (applicants and outcomes) is not available.
 */

export const ENGINE_VERSION = 'adm-rec-1';

export const THRESHOLDS = {
  reachUtmeGap: 20,
  reachAggregateShare: 0.05,
  reachPostUtmeShare: 0.1,
  competitivePostUtmeShare: 0.5,
  perTier: 12,
} as const;

const BENCHMARK_ORDER = ['DEPARTMENTAL', 'MERIT', 'ADMITTED_LOWEST', 'CATCHMENT', 'ELDS', 'SUPPLEMENTARY'];
const COMPETITIVE_KINDS = new Set(['DEPARTMENTAL', 'MERIT', 'ADMITTED_LOWEST']);

export type Tier = 'COMPETITIVE' | 'REACH' | 'ALTERNATIVE';

export type CandidateInstitution = {
  id: string;
  slug: string;
  name: string;
  shortName: string | null;
  state: string;
  city: string | null;
  type: string;
  ownership: string;
  isDemo: boolean;
};

export type Candidate = {
  offeringId: string;
  institution: CandidateInstitution;
  course: { id: string; slug: string; name: string; field: string };
  eligibility: EligibilityResult;
  requirementVerification: Verification | null;
  requirementSession: string | null;
  /** Cut-offs recorded for this course (any kind, any session). */
  cutoffs: CutoffInput[];
  formula: (FormulaInput & { verification: Verification; sessionName: string }) | null;
};

export type Preferences = {
  courseIds: string[];
  relatedFields: string[];
  institutionIds: string[];
  states: string[];
  types: string[];
  ownership: string[];
};

export type Benchmark = {
  kind: string;
  scoreType: string;
  value: number;
  maxScore: number | null;
  sessionName: string;
  verification: Verification;
  label: string | null;
  source: CutoffInput['source'];
};

export type RecommendationItem = {
  offeringId: string;
  institution: CandidateInstitution;
  course: Candidate['course'];
  tier: Tier;
  eligibility: { outcome: string; summary: string };
  studentScore: { type: string; value: number; max: number | null; label: string } | null;
  benchmark: Benchmark | null;
  /** Unverified figures, shown for context only. */
  unverifiedBenchmarks: Benchmark[];
  margin: number | null;
  postUtmeNeeded: { needed: number; max: number } | null;
  strengths: string[];
  missing: string[];
  explanation: string;
  preferenceReasons: string[];
  dataStatus: { requirement: Verification | null; requirementSession: string | null; benchmark: Verification | null };
  isDemo: boolean;
  score: number;
};

export type HeldBack = {
  offeringId: string;
  institution: CandidateInstitution;
  course: Candidate['course'];
  reason: string;
  outcome: string;
};

export type SubjectInsight = { subject: string; detail: string };

export type RecommendationReport = {
  engineVersion: string;
  tiers: Record<Tier, RecommendationItem[]>;
  /** Preferred courses that could not be judged (missing or unverified data, missing results). */
  unassessed: HeldBack[];
  /** Preferred courses the learner is not eligible for, with the reason. */
  notEligible: HeldBack[];
  courses: Array<{ courseId: string; slug: string; name: string; institutions: number; bestTier: Tier }>;
  strengths: SubjectInsight[];
  weaknesses: SubjectInsight[];
  counts: { considered: number; eligible: number; belowBenchmark: number; notEligible: number; unassessed: number };
  profileGaps: string[];
  thresholds: typeof THRESHOLDS;
};

function toBenchmark(cutoff: CutoffInput): Benchmark {
  return {
    kind: cutoff.kind,
    scoreType: cutoff.scoreType,
    value: cutoff.value,
    maxScore: cutoff.maxScore,
    sessionName: cutoff.sessionName,
    verification: cutoff.verification,
    label: cutoff.label ?? null,
    source: cutoff.source ?? null,
  };
}

/** The most recent competitive cut-off, preferring departmental marks. */
export function pickBenchmark(cutoffs: CutoffInput[], trustedOnly: boolean) {
  const usable = cutoffs.filter(
    (cutoff) => COMPETITIVE_KINDS.has(cutoff.kind) && (!trustedOnly || isTrusted(cutoff.verification)),
  );
  usable.sort(
    (a, b) =>
      b.sessionStartYear - a.sessionStartYear || BENCHMARK_ORDER.indexOf(a.kind) - BENCHMARK_ORDER.indexOf(b.kind),
  );
  return usable[0] ?? null;
}

const KIND_NAME: Record<string, string> = {
  DEPARTMENTAL: 'departmental cut-off',
  MERIT: 'merit cut-off',
  ADMITTED_LOWEST: 'lowest score admitted',
  CATCHMENT: 'catchment cut-off',
  ELDS: 'ELDS cut-off',
  SUPPLEMENTARY: 'supplementary cut-off',
};

function fmt(value: number) {
  return Number.isInteger(value) ? String(value) : value.toFixed(2).replace(/\.?0+$/, '');
}

type Classification = {
  tier: Tier | 'BELOW';
  studentScore: RecommendationItem['studentScore'];
  margin: number | null;
  postUtmeNeeded: RecommendationItem['postUtmeNeeded'];
  explanation: string;
};

/** Compares one eligible candidate with its benchmark. */
export function classify(candidate: Candidate): Classification {
  const cutoff = pickBenchmark(candidate.cutoffs, true);
  const utme = candidate.eligibility.utmeUsed;
  const post = candidate.eligibility.postUtmeUsed;

  if (!cutoff) {
    return {
      tier: 'ALTERNATIVE',
      studentScore: utme ? { type: 'UTME', value: utme.total, max: 400, label: `UTME ${utme.total}` } : null,
      margin: null,
      postUtmeNeeded: null,
      explanation:
        'You meet the published requirements on record. There is no verified cut-off history for this course yet, so we cannot say how competitive your score is.',
    };
  }

  const what = `the ${cutoff.sessionName} ${KIND_NAME[cutoff.kind] ?? 'cut-off'} of ${fmt(cutoff.value)}`;

  if (cutoff.scoreType === 'UTME') {
    if (!utme) {
      return { tier: 'ALTERNATIVE', studentScore: null, margin: null, postUtmeNeeded: null, explanation: 'Add your UTME score to compare with the cut-off.' };
    }
    const margin = utme.total - cutoff.value;
    const studentScore = { type: 'UTME', value: utme.total, max: 400, label: `UTME ${utme.total}` };
    if (margin >= 0) {
      return { tier: 'COMPETITIVE', studentScore, margin, postUtmeNeeded: null, explanation: `Your UTME score of ${utme.total} is ${fmt(margin)} above ${what}.` };
    }
    const gap = -margin;
    return {
      tier: gap <= THRESHOLDS.reachUtmeGap ? 'REACH' : 'BELOW',
      studentScore,
      margin,
      postUtmeNeeded: null,
      explanation: `Your UTME score of ${utme.total} is ${fmt(gap)} below ${what}.`,
    };
  }

  if (cutoff.scoreType === 'POST_UTME') {
    if (!post) {
      return {
        tier: 'ALTERNATIVE',
        studentScore: null,
        margin: null,
        postUtmeNeeded: null,
        explanation: `The benchmark is a Post-UTME score (${what}). Add your Post-UTME score to compare.`,
      };
    }
    const max = cutoff.maxScore ?? post.maxScore;
    const value = (post.score / post.maxScore) * max;
    const margin = value - cutoff.value;
    const studentScore = { type: 'POST_UTME', value: Number(value.toFixed(2)), max, label: `Post-UTME ${fmt(post.score)}/${post.maxScore}` };
    if (margin >= 0) {
      return { tier: 'COMPETITIVE', studentScore, margin, postUtmeNeeded: null, explanation: `Your Post-UTME score is ${fmt(margin)} above ${what}.` };
    }
    return {
      tier: -margin <= THRESHOLDS.reachPostUtmeShare * max ? 'REACH' : 'BELOW',
      studentScore,
      margin,
      postUtmeNeeded: null,
      explanation: `Your Post-UTME score is ${fmt(-margin)} below ${what}.`,
    };
  }

  // Aggregate benchmark: needs a verified formula.
  const formula = candidate.formula;
  if (!formula || !isTrusted(formula.verification)) {
    return {
      tier: 'ALTERNATIVE',
      studentScore: null,
      margin: null,
      postUtmeNeeded: null,
      explanation: `The benchmark is an aggregate score (${what}), but this institution's aggregate formula is not verified yet, so we cannot compare.`,
    };
  }
  const target = cutoff.maxScore && cutoff.maxScore !== formula.maxScore ? (cutoff.value / cutoff.maxScore) * formula.maxScore : cutoff.value;
  const inputs = {
    utmeTotal: utme?.total ?? null,
    postUtme: post ? { score: post.score, maxScore: post.maxScore } : null,
    olevelGrades: candidate.eligibility.olevelUsed?.grades ?? null,
  };
  const aggregate = computeAggregate(formula, inputs);
  if (aggregate.total !== null) {
    const margin = aggregate.total - target;
    const studentScore = { type: 'AGGREGATE', value: aggregate.total, max: formula.maxScore, label: `Aggregate ${fmt(aggregate.total)}` };
    if (margin >= 0) {
      return { tier: 'COMPETITIVE', studentScore, margin, postUtmeNeeded: null, explanation: `Your aggregate of ${fmt(aggregate.total)} is ${fmt(margin)} above ${what}.` };
    }
    return {
      tier: -margin <= THRESHOLDS.reachAggregateShare * formula.maxScore ? 'REACH' : 'BELOW',
      studentScore,
      margin,
      postUtmeNeeded: null,
      explanation: `Your aggregate of ${fmt(aggregate.total)} is ${fmt(-margin)} below ${what}.`,
    };
  }

  const postMax = post?.maxScore ?? 100;
  const needed = postUtmeNeeded(formula, inputs, target, postMax);
  if (needed && aggregate.missing.length === 1 && aggregate.missing[0] === 'Post-UTME score') {
    if (!needed.possible) {
      return {
        tier: 'BELOW',
        studentScore: null,
        margin: null,
        postUtmeNeeded: { needed: needed.needed, max: needed.max },
        explanation: `Even full marks in the Post-UTME would not reach ${what}.`,
      };
    }
    const share = needed.needed / needed.max;
    return {
      tier: share <= THRESHOLDS.competitivePostUtmeShare ? 'COMPETITIVE' : 'REACH',
      studentScore: { type: 'AGGREGATE', value: aggregate.partialTotal, max: formula.maxScore, label: 'Aggregate before Post-UTME' },
      margin: null,
      postUtmeNeeded: { needed: needed.needed, max: needed.max },
      explanation: `To reach ${what} you would need about ${fmt(needed.needed)}/${needed.max} in the Post-UTME.`,
    };
  }

  return {
    tier: 'ALTERNATIVE',
    studentScore: null,
    margin: null,
    postUtmeNeeded: null,
    explanation: `The benchmark is an aggregate score (${what}). Missing for the calculation: ${aggregate.missing.join(', ')}.`,
  };
}

function preferenceReasons(candidate: Candidate, prefs: Preferences) {
  const reasons: string[] = [];
  if (prefs.courseIds.includes(candidate.course.id)) reasons.push('A course you chose');
  else if (prefs.relatedFields.includes(candidate.course.field)) reasons.push(`Related to your chosen courses (${candidate.course.field})`);
  if (prefs.institutionIds.includes(candidate.institution.id)) reasons.push('An institution you saved');
  if (prefs.states.includes(candidate.institution.state)) reasons.push(`In ${candidate.institution.state}, a state you prefer`);
  if (prefs.types.includes(candidate.institution.type)) reasons.push('An institution type you prefer');
  if (prefs.ownership.includes(candidate.institution.ownership)) reasons.push('An ownership type you prefer');
  return reasons;
}

function preferenceScore(candidate: Candidate, prefs: Preferences) {
  let score = 0;
  if (prefs.courseIds.includes(candidate.course.id)) score += 6;
  else if (prefs.relatedFields.includes(candidate.course.field)) score += 2;
  if (prefs.institutionIds.includes(candidate.institution.id)) score += 4;
  if (prefs.states.includes(candidate.institution.state)) score += 2;
  if (prefs.types.includes(candidate.institution.type)) score += 1;
  if (prefs.ownership.includes(candidate.institution.ownership)) score += 1;
  return score;
}

function itemStrengths(candidate: Candidate) {
  const strengths: string[] = [];
  for (const check of candidate.eligibility.checks) {
    if (check.status !== 'MET') continue;
    if (check.key === 'utme-score') strengths.push(`UTME: ${check.explanation}`);
    if (check.key === 'olevel-credits') strengths.push(`O'Level: ${check.explanation}`);
  }
  if (candidate.eligibility.checks.some((check) => check.key.startsWith('utme-subjects') && check.status === 'MET')) {
    strengths.push('Your UTME subjects fit this course.');
  }
  return strengths;
}

function itemMissing(candidate: Candidate) {
  return candidate.eligibility.checks
    .filter((check) => ['NOT_MET', 'MISSING', 'PENDING', 'UNKNOWN', 'MANUAL'].includes(check.status))
    .map((check) => `${check.requirement}${check.action ? ` — ${check.action}` : ''}`);
}

/** What the learner does well and less well, from their own results only. */
export function subjectInsights(student: StudentAcademics, subjectName: (code: string) => string) {
  const strengths: SubjectInsight[] = [];
  const weaknesses: SubjectInsight[] = [];
  const utme = [...student.utme].sort((a, b) => b.examYear - a.examYear)[0];
  if (utme) {
    for (const { subjectCode, score } of [...utme.scores].sort((a, b) => b.score - a.score)) {
      if (score >= 70) strengths.push({ subject: subjectName(subjectCode), detail: `UTME ${score}/100` });
      else if (score < 50) weaknesses.push({ subject: subjectName(subjectCode), detail: `UTME ${score}/100` });
    }
  }
  const best: Record<string, string> = {};
  for (const sitting of student.sittings.filter((entry) => entry.status === 'RELEASED')) {
    for (const { subjectCode, grade } of sitting.grades) {
      const current = best[subjectCode];
      if (!current || (gradeRank(grade) ?? 9) < (gradeRank(current) ?? 9)) best[subjectCode] = grade;
    }
  }
  for (const [code, grade] of Object.entries(best)) {
    const rank = gradeRank(grade) ?? 9;
    if (rank <= 3) strengths.push({ subject: subjectName(code), detail: `O'Level ${grade}` });
    else if (rank > 6) weaknesses.push({ subject: subjectName(code), detail: `O'Level ${grade} (not a credit)` });
  }
  return { strengths, weaknesses };
}

export function profileGaps(student: StudentAcademics, prefs: Preferences) {
  const gaps: string[] = [];
  if (student.utme.length === 0) gaps.push('Add your JAMB UTME result.');
  else if (student.utme.every((result) => result.scores.length < 4)) gaps.push('Add all four UTME subject scores.');
  if (!student.sittings.some((sitting) => sitting.status === 'RELEASED')) gaps.push("Add your WAEC, NECO or GCE result.");
  if (prefs.courseIds.length === 0) gaps.push('Choose the courses you are interested in.');
  return gaps;
}

export function buildRecommendations(
  candidates: Candidate[],
  student: StudentAcademics,
  prefs: Preferences,
  subjectName: (code: string) => string,
): RecommendationReport {
  const tiers: Record<Tier, RecommendationItem[]> = { COMPETITIVE: [], REACH: [], ALTERNATIVE: [] };
  const unassessed: HeldBack[] = [];
  const notEligible: HeldBack[] = [];
  const counts = { considered: candidates.length, eligible: 0, belowBenchmark: 0, notEligible: 0, unassessed: 0 };

  for (const candidate of candidates) {
    const isPreferred =
      prefs.courseIds.includes(candidate.course.id) || prefs.institutionIds.includes(candidate.institution.id);
    const outcome = candidate.eligibility.outcome;

    if (outcome === 'NOT_ELIGIBLE') {
      counts.notEligible += 1;
      if (isPreferred) {
        const failed = candidate.eligibility.checks.filter((check) => check.status === 'NOT_MET');
        notEligible.push({
          offeringId: candidate.offeringId,
          institution: candidate.institution,
          course: candidate.course,
          outcome,
          reason: failed.map((check) => `${check.requirement}: ${check.explanation}`).join(' '),
        });
      }
      continue;
    }
    if (outcome !== 'ELIGIBLE') {
      counts.unassessed += 1;
      if (isPreferred) {
        unassessed.push({
          offeringId: candidate.offeringId,
          institution: candidate.institution,
          course: candidate.course,
          outcome,
          reason: candidate.eligibility.summary,
        });
      }
      continue;
    }

    counts.eligible += 1;
    const classification = classify(candidate);
    if (classification.tier === 'BELOW') {
      counts.belowBenchmark += 1;
      if (isPreferred) {
        notEligible.push({
          offeringId: candidate.offeringId,
          institution: candidate.institution,
          course: candidate.course,
          outcome: 'BELOW_BENCHMARK',
          reason: `You are eligible, but well below recent cut-offs. ${classification.explanation}`,
        });
      }
      continue;
    }

    const benchmark = pickBenchmark(candidate.cutoffs, true);
    const unverified = candidate.cutoffs
      .filter((cutoff) => COMPETITIVE_KINDS.has(cutoff.kind) && !isTrusted(cutoff.verification))
      .sort((a, b) => b.sessionStartYear - a.sessionStartYear)
      .slice(0, 3)
      .map(toBenchmark);
    const prefScore = preferenceScore(candidate, prefs);
    tiers[classification.tier].push({
      offeringId: candidate.offeringId,
      institution: candidate.institution,
      course: candidate.course,
      tier: classification.tier,
      eligibility: { outcome, summary: candidate.eligibility.summary },
      studentScore: classification.studentScore,
      benchmark: benchmark ? toBenchmark(benchmark) : null,
      unverifiedBenchmarks: unverified,
      margin: classification.margin,
      postUtmeNeeded: classification.postUtmeNeeded,
      strengths: itemStrengths(candidate),
      missing: itemMissing(candidate),
      explanation: classification.explanation,
      preferenceReasons: preferenceReasons(candidate, prefs),
      dataStatus: {
        requirement: candidate.requirementVerification,
        requirementSession: candidate.requirementSession,
        benchmark: benchmark?.verification ?? null,
      },
      isDemo: candidate.institution.isDemo,
      score: prefScore * 100 + (classification.margin ?? 0),
    });
  }

  for (const tier of Object.keys(tiers) as Tier[]) {
    tiers[tier].sort((a, b) => b.score - a.score || a.institution.name.localeCompare(b.institution.name));
    tiers[tier] = tiers[tier].slice(0, THRESHOLDS.perTier);
  }

  const tierRank: Record<Tier, number> = { COMPETITIVE: 0, REACH: 1, ALTERNATIVE: 2 };
  const byCourse = new Map<string, { courseId: string; slug: string; name: string; institutions: Set<string>; bestTier: Tier }>();
  for (const item of [...tiers.COMPETITIVE, ...tiers.REACH, ...tiers.ALTERNATIVE]) {
    const entry = byCourse.get(item.course.id) ?? {
      courseId: item.course.id,
      slug: item.course.slug,
      name: item.course.name,
      institutions: new Set<string>(),
      bestTier: item.tier,
    };
    entry.institutions.add(item.institution.id);
    if (tierRank[item.tier] < tierRank[entry.bestTier]) entry.bestTier = item.tier;
    byCourse.set(item.course.id, entry);
  }
  const courses = Array.from(byCourse.values())
    .map((entry) => ({ ...entry, institutions: entry.institutions.size }))
    .sort((a, b) => tierRank[a.bestTier] - tierRank[b.bestTier] || b.institutions - a.institutions);

  const insights = subjectInsights(student, subjectName);
  return {
    engineVersion: ENGINE_VERSION,
    tiers,
    unassessed: unassessed.slice(0, 20),
    notEligible: notEligible.slice(0, 20),
    courses,
    strengths: insights.strengths,
    weaknesses: insights.weaknesses,
    counts,
    profileGaps: profileGaps(student, prefs),
    thresholds: THRESHOLDS,
  };
}
