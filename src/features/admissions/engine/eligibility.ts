import { matchRules } from './matching';
import { describeOlevelRule, evaluateOlevel, type OlevelCombination } from './olevel';
import type {
  CheckStatus,
  EligibilityCheck,
  Outcome,
  PostUtmeInput,
  RequirementInput,
  StudentAcademics,
  SubjectRule,
  UtmeResultInput,
  Verification,
} from './types';

/*
 * The eligibility checker. Given one course's requirement for a session and
 * the learner's results, it checks every rule the data records and says, for
 * each, what was asked, what the learner has, and whether it is met.
 *
 * Outcome:
 *   no requirement on record            → UNABLE_TO_VERIFY
 *   requirement unverified or outdated  → UNABLE_TO_VERIFY (the checks still
 *                                          run, as a provisional outcome)
 *   any check NOT_MET                   → NOT_ELIGIBLE
 *   any check MISSING (learner's data)  → INCOMPLETE
 *   any check UNKNOWN (our data)        → UNABLE_TO_VERIFY
 *   otherwise                           → ELIGIBLE
 *
 * ELIGIBLE means the learner meets the published minimums. It never means
 * admission is likely: that depends on competition, which is judged against
 * cut-off history separately (recommend.ts).
 */

export type UtmeMinimum = {
  value: number;
  /** Where the minimum comes from: this course, the institution, or JAMB. */
  level: 'COURSE' | 'INSTITUTION' | 'NATIONAL';
  sessionName: string;
  verification: Verification;
  label: string;
};

export type EligibilityInput = {
  requirement: RequirementInput | null;
  student: StudentAcademics;
  institutionId: string;
  /** The UTME minimum to apply, resolved by the caller (course → institution → JAMB). */
  utmeMinimum: UtmeMinimum | null;
  /** True when the requirement belongs to an earlier session than the one asked for. */
  requirementFromEarlierSession?: boolean;
  targetSessionName?: string;
  subjectName: (code: string) => string;
};

export type EligibilityResult = {
  outcome: Outcome;
  provisionalOutcome: Outcome | null;
  checks: EligibilityCheck[];
  summary: string;
  utmeUsed: UtmeResultInput | null;
  olevelUsed: OlevelCombination | null;
  postUtmeUsed: PostUtmeInput | null;
};

const VERIFIED: Verification[] = ['VERIFIED', 'OFFICIAL'];

export function isTrusted(verification: Verification) {
  return VERIFIED.includes(verification);
}

/** The UTME result to use: the one written for the target session, else the latest. */
export function pickUtme(results: UtmeResultInput[], sessionStartYear?: number) {
  if (results.length === 0) return null;
  const forSession = sessionStartYear ? results.find((result) => result.examYear === sessionStartYear) : undefined;
  return forSession ?? [...results].sort((a, b) => b.examYear - a.examYear)[0];
}

export function pickPostUtme(results: PostUtmeInput[], institutionId: string, sessionStartYear?: number) {
  const mine = results.filter((result) => result.institutionId === institutionId);
  if (mine.length === 0) return null;
  return (
    mine.find((result) => sessionStartYear && result.sessionStartYear === sessionStartYear) ??
    [...mine].sort((a, b) => (b.sessionStartYear ?? 0) - (a.sessionStartYear ?? 0))[0]
  );
}

function describeUtmeRule(rule: SubjectRule, subjectName: (code: string) => string) {
  if (rule.label) return rule.label;
  const names = rule.from.map(subjectName);
  if (rule.pick >= rule.from.length) return names.join(', ');
  return `${rule.pick} of ${names.join(', ')}`;
}

function utmeChecks(input: EligibilityInput, utme: UtmeResultInput | null): EligibilityCheck[] {
  const { requirement, utmeMinimum, subjectName } = input;
  const checks: EligibilityCheck[] = [];

  // Score
  if (!utmeMinimum) {
    checks.push({
      key: 'utme-score',
      requirement: 'Minimum UTME score',
      studentResult: utme ? String(utme.total) : 'Not entered',
      status: 'UNKNOWN',
      explanation: 'No minimum UTME score is on record for this course or institution.',
    });
  } else if (!utme) {
    checks.push({
      key: 'utme-score',
      requirement: `${utmeMinimum.value} or more (${utmeMinimum.label})`,
      studentResult: 'Not entered',
      status: 'MISSING',
      explanation: 'Add your UTME result to check this.',
      action: 'Enter your JAMB UTME score and subject scores in your academic profile.',
    });
  } else {
    const met = utme.total >= utmeMinimum.value;
    checks.push({
      key: 'utme-score',
      requirement: `${utmeMinimum.value} or more (${utmeMinimum.label})`,
      studentResult: `${utme.total} (UTME ${utme.examYear})`,
      status: met ? 'MET' : 'NOT_MET',
      explanation: met
        ? `Your score is ${utme.total - utmeMinimum.value} above the minimum.`
        : `Your score is ${utmeMinimum.value - utme.total} below the minimum.`,
      action: met ? undefined : 'Consider courses or institutions with a lower minimum, or plan to rewrite the UTME.',
    });
  }

  // Subject combination
  const rules = requirement?.utmeRules ?? [];
  if (rules.length === 0) {
    checks.push({
      key: 'utme-subjects',
      requirement: 'UTME subject combination',
      studentResult: utme ? utme.scores.map((score) => subjectName(score.subjectCode)).join(', ') : 'Not entered',
      status: 'UNKNOWN',
      explanation: 'The UTME subject combination for this course is not on record yet.',
      action: "Check the JAMB brochure or the institution's admission guide for the required subjects.",
    });
  } else if (!utme || utme.scores.length === 0) {
    checks.push({
      key: 'utme-subjects',
      requirement: rules.map((rule) => describeUtmeRule(rule, subjectName)).join('; '),
      studentResult: 'Not entered',
      status: 'MISSING',
      explanation: 'Add your UTME subjects to check the combination.',
      action: 'Enter the four subjects you wrote in the UTME.',
    });
  } else {
    const match = matchRules(rules, utme.scores.map((score) => score.subjectCode));
    for (const [index, entry] of match.rules.entries()) {
      const met = entry.short === 0;
      checks.push({
        key: `utme-subjects-${index}`,
        requirement: `UTME: ${describeUtmeRule(entry.rule, subjectName)}`,
        studentResult: entry.matched.length ? entry.matched.map(subjectName).join(', ') : 'None of these',
        status: met ? 'MET' : 'NOT_MET',
        explanation: met
          ? 'Covered by your UTME subjects.'
          : `You need ${entry.short} more subject${entry.short === 1 ? '' : 's'} from this group in your UTME combination.`,
        action: met
          ? undefined
          : 'Your UTME combination does not suit this course. Look at courses that accept the subjects you wrote.',
      });
    }
  }

  // Year
  if (utme && requirement && utme.examYear !== requirement.sessionStartYear && !input.requirementFromEarlierSession) {
    checks.push({
      key: 'utme-year',
      requirement: `UTME for the ${requirement.sessionName} session`,
      studentResult: `UTME ${utme.examYear}`,
      status: 'WARNING',
      explanation: `JAMB results are used for admission in the year they were written. A ${requirement.sessionName} admission normally needs the ${requirement.sessionStartYear} UTME.`,
    });
  }

  return checks;
}

function olevelChecks(input: EligibilityInput): { checks: EligibilityCheck[]; used: OlevelCombination | null } {
  const { requirement, student, subjectName } = input;
  const checks: EligibilityCheck[] = [];
  if (!requirement) return { checks, used: null };

  const rules = requirement.olevelRules;
  if (rules.length === 0) {
    checks.push({
      key: 'olevel-subjects',
      requirement: "O'Level subjects",
      studentResult: '—',
      status: 'UNKNOWN',
      explanation: "The O'Level subject requirements for this course are not on record yet.",
      action: "Check the institution's admission guide for the five required credits.",
    });
  }

  const evaluation = evaluateOlevel(student.sittings, requirement);
  const bodies = requirement.acceptedBodies.join(', ').replaceAll('_', ' ');

  for (const sitting of evaluation.excludedBodies) {
    checks.push({
      key: `olevel-body-${sitting.id}`,
      requirement: `Accepted examinations: ${bodies}`,
      studentResult: `${sitting.body.replace('_', ' ')} ${sitting.examYear}`,
      status: 'WARNING',
      explanation: `This course does not list ${sitting.body.replace('_', ' ')} among accepted examinations, so that result was not counted.`,
    });
  }

  if (evaluation.usable.length === 0) {
    const awaiting = evaluation.awaiting.length > 0;
    checks.push({
      key: 'olevel-results',
      requirement: `${requirement.olevelMinCredits} credits including the required subjects, in at most ${requirement.olevelMaxSittings} sitting${requirement.olevelMaxSittings === 1 ? '' : 's'}`,
      studentResult: awaiting ? 'Awaiting result' : 'Not entered',
      status: 'MISSING',
      explanation: awaiting
        ? 'Your result is still awaited, so it cannot be checked yet.'
        : "Add your WAEC, NECO or GCE result to check the O'Level requirements.",
      action: awaiting
        ? 'Update your profile when the result is released.'
        : "Enter your O'Level grades in your academic profile.",
    });
    return { checks, used: null };
  }

  const best = evaluation.best!;
  for (const [index, entry] of best.rules.entries()) {
    const met = entry.short === 0;
    const rule = entry.rule;
    const shown = rule.from
      .filter((code) => best.grades[code])
      .map((code) => `${subjectName(code)} ${best.grades[code]}`);
    checks.push({
      key: `olevel-rule-${index}`,
      requirement: `O'Level: ${describeOlevelRule(rule, subjectName)}`,
      studentResult: shown.length ? shown.join(', ') : 'Not in your results',
      status: met ? 'MET' : evaluation.awaiting.length > 0 ? 'MISSING' : 'NOT_MET',
      explanation: met
        ? `Met with ${entry.matched.map((code) => `${subjectName(code)} (${best.grades[code]})`).join(', ')}.`
        : `${entry.short} more subject${entry.short === 1 ? '' : 's'} from this group at the required grade.`,
      action: met
        ? undefined
        : evaluation.awaiting.length > 0
          ? 'Check again when your awaited result is released.'
          : 'You may need another sitting to make up this subject, or a course that does not require it.',
    });
  }

  checks.push({
    key: 'olevel-credits',
    requirement: `At least ${requirement.olevelMinCredits} credits`,
    studentResult: `${best.credits} credit${best.credits === 1 ? '' : 's'}`,
    status: best.creditsMet ? 'MET' : evaluation.awaiting.length > 0 ? 'MISSING' : 'NOT_MET',
    explanation: best.creditsMet
      ? `You have ${best.credits} credits in the sitting${best.sittingIds.length === 1 ? '' : 's'} used.`
      : `You have ${best.credits}; ${requirement.olevelMinCredits - best.credits} more needed.`,
  });

  // Sittings: did the limit stop the learner from qualifying?
  const unlimited = evaluation.bestUnlimited;
  const blockedBySittings = !best.passes && unlimited?.passes;
  checks.push({
    key: 'olevel-sittings',
    requirement: `At most ${requirement.olevelMaxSittings} sitting${requirement.olevelMaxSittings === 1 ? '' : 's'}`,
    studentResult: `${best.sittingIds.length} used`,
    status: blockedBySittings ? 'NOT_MET' : 'MET',
    explanation: blockedBySittings
      ? `Your results meet the subject rules only when ${unlimited!.sittingIds.length} sittings are combined, but this course accepts at most ${requirement.olevelMaxSittings}.`
      : `Your best combination uses ${best.sittingIds.length} sitting${best.sittingIds.length === 1 ? '' : 's'}.`,
    action: blockedBySittings ? 'Look for courses or institutions that accept more sittings.' : undefined,
  });

  return { checks, used: best };
}

function postUtmeCheck(input: EligibilityInput, post: PostUtmeInput | null): EligibilityCheck | null {
  const { requirement } = input;
  if (!requirement?.postUtmeRequired) return null;
  if (!post) {
    return {
      key: 'post-utme',
      requirement:
        requirement.postUtmeMinScore !== null
          ? `Post-UTME screening, ${requirement.postUtmeMinScore}${requirement.postUtmeMaxScore ? `/${requirement.postUtmeMaxScore}` : ''} or more`
          : 'Post-UTME screening',
      studentResult: 'Not taken yet',
      status: 'PENDING',
      explanation: 'This institution screens candidates after the UTME. Meeting the other requirements lets you sit it.',
      action: 'Watch for the Post-UTME registration announcement and add your score when you have it.',
    };
  }
  if (requirement.postUtmeMinScore === null) {
    return {
      key: 'post-utme',
      requirement: 'Post-UTME screening',
      studentResult: `${post.score}/${post.maxScore}`,
      status: 'MET',
      explanation: 'You have a Post-UTME score. No separate minimum is on record; it counts towards the aggregate.',
    };
  }
  const max = requirement.postUtmeMaxScore ?? post.maxScore;
  const normalised = max === post.maxScore ? post.score : (post.score / post.maxScore) * max;
  const met = normalised >= requirement.postUtmeMinScore;
  return {
    key: 'post-utme',
    requirement: `Post-UTME: ${requirement.postUtmeMinScore}/${max} or more`,
    studentResult: `${post.score}/${post.maxScore}`,
    status: met ? 'MET' : 'NOT_MET',
    explanation: met ? 'Your Post-UTME score meets the minimum.' : 'Your Post-UTME score is below the minimum.',
  };
}

function decide(checks: EligibilityCheck[]): Outcome {
  const has = (status: CheckStatus) => checks.some((check) => check.status === status);
  if (has('NOT_MET')) return 'NOT_ELIGIBLE';
  if (has('MISSING')) return 'INCOMPLETE';
  if (has('UNKNOWN')) return 'UNABLE_TO_VERIFY';
  return 'ELIGIBLE';
}

const SUMMARY: Record<Outcome, string> = {
  ELIGIBLE:
    'You meet the published minimum requirements we have on record. This does not guarantee admission: places are competitive.',
  NOT_ELIGIBLE: 'You do not meet at least one requirement. See the checks marked "Does not meet".',
  INCOMPLETE: 'Some of your results are missing, so the check is not complete.',
  UNABLE_TO_VERIFY: 'We cannot confirm eligibility because the requirement data is missing or not yet verified.',
};

export function evaluateEligibility(input: EligibilityInput): EligibilityResult {
  const { requirement, student, institutionId } = input;
  const year = requirement?.sessionStartYear;
  const utme = pickUtme(student.utme, year);
  const post = pickPostUtme(student.postUtme, institutionId, year);

  if (!requirement) {
    return {
      outcome: 'UNABLE_TO_VERIFY',
      provisionalOutcome: null,
      checks: [
        {
          key: 'requirement',
          requirement: 'Admission requirements',
          studentResult: '—',
          status: 'UNKNOWN',
          explanation: 'We have no admission requirements on record for this course yet.',
          action: "Check the institution's official admission guide, or ask an adviser.",
        },
      ],
      summary: 'We have no admission requirements on record for this course yet, so eligibility cannot be checked.',
      utmeUsed: utme,
      olevelUsed: null,
      postUtmeUsed: post,
    };
  }

  const checks: EligibilityCheck[] = [];
  if (input.requirementFromEarlierSession) {
    checks.push({
      key: 'session',
      requirement: `Requirements for ${input.targetSessionName ?? 'the session you chose'}`,
      studentResult: '—',
      status: 'WARNING',
      explanation: `Requirements for that session are not on record yet, so the ${requirement.sessionName} requirements were used. They may change.`,
    });
  }
  checks.push(...utmeChecks(input, utme));
  const olevel = olevelChecks(input);
  checks.push(...olevel.checks);
  const postCheck = postUtmeCheck(input, post);
  if (postCheck) checks.push(postCheck);
  for (const [index, condition] of requirement.otherConditions.entries()) {
    checks.push({
      key: `other-${index}`,
      requirement: condition,
      studentResult: '—',
      status: 'MANUAL',
      explanation: 'We cannot check this automatically. Make sure it applies to you.',
    });
  }

  const computed = decide(checks);
  const trusted = isTrusted(requirement.verification);
  const outcome = trusted ? computed : 'UNABLE_TO_VERIFY';
  const summary = trusted
    ? SUMMARY[computed]
    : `These requirements are ${requirement.verification === 'OUTDATED' ? 'out of date' : 'not yet verified'}, so the result is provisional: on this data you would be "${computed.replaceAll('_', ' ').toLowerCase()}". Confirm with the institution before relying on it.`;

  return {
    outcome,
    provisionalOutcome: trusted ? null : computed,
    checks,
    summary,
    utmeUsed: utme,
    olevelUsed: olevel.used,
    postUtmeUsed: post,
  };
}
