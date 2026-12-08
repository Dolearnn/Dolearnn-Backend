import { betterGrade, describeMinGrade, isCredit, meetsGrade } from './grades';
import { filledPlaces, matchRules, type RuleMatch } from './matching';
import type { ExamBody, OlevelRule, OlevelSittingInput } from './types';

/*
 * O'Level checks across sittings. Institutions accept results from at most
 * one or two sittings, so every allowed combination of the learner's
 * released results is tried and the best one is kept: the one that meets all
 * the rules if any does, otherwise the one that comes closest.
 */

// More sittings than this is unusual; cap the search to keep it instant.
const MAX_SITTINGS_CONSIDERED = 8;

export type OlevelCombination = {
  sittingIds: string[];
  /** Best grade per subject across the combined sittings. */
  grades: Record<string, string>;
  rules: Array<RuleMatch & { rule: OlevelRule }>;
  rulesMet: boolean;
  credits: number;
  creditsMet: boolean;
  passes: boolean;
};

export type OlevelEvaluation = {
  /** Best combination within the institution's sitting limit (null: none usable). */
  best: OlevelCombination | null;
  /** Best combination using every usable sitting, to explain a sittings problem. */
  bestUnlimited: OlevelCombination | null;
  usable: OlevelSittingInput[];
  excludedBodies: OlevelSittingInput[];
  awaiting: OlevelSittingInput[];
};

function combinations<T>(items: T[], maxSize: number): T[][] {
  const result: T[][] = [];
  const walk = (start: number, current: T[]) => {
    if (current.length > 0) result.push([...current]);
    if (current.length === maxSize) return;
    for (let i = start; i < items.length; i += 1) {
      current.push(items[i]);
      walk(i + 1, current);
      current.pop();
    }
  };
  walk(0, []);
  return result;
}

export function combineGrades(sittings: OlevelSittingInput[]) {
  const grades: Record<string, string> = {};
  for (const sitting of sittings) {
    for (const { subjectCode, grade } of sitting.grades) {
      grades[subjectCode] = betterGrade(grades[subjectCode], grade) ?? grade;
    }
  }
  return grades;
}

function evaluateCombination(
  sittings: OlevelSittingInput[],
  rules: OlevelRule[],
  minCredits: number,
): OlevelCombination {
  const grades = combineGrades(sittings);
  const match = matchRules(rules, Object.keys(grades), (rule, subject) =>
    rule.from.includes(subject) && meetsGrade(grades[subject], rule.minGrade),
  );
  const credits = Object.values(grades).filter((grade) => isCredit(grade)).length;
  const creditsMet = credits >= minCredits;
  return {
    sittingIds: sittings.map((sitting) => sitting.id),
    grades,
    rules: match.rules,
    rulesMet: match.satisfied,
    credits,
    creditsMet,
    passes: match.satisfied && creditsMet,
  };
}

function better(a: OlevelCombination, b: OlevelCombination | null) {
  if (!b) return true;
  if (a.passes !== b.passes) return a.passes;
  const filledA = filledPlaces({ rules: a.rules, satisfied: a.rulesMet });
  const filledB = filledPlaces({ rules: b.rules, satisfied: b.rulesMet });
  if (filledA !== filledB) return filledA > filledB;
  if (a.credits !== b.credits) return a.credits > b.credits;
  // Fewer sittings is the stronger record.
  return a.sittingIds.length < b.sittingIds.length;
}

function bestOf(usable: OlevelSittingInput[], maxSize: number, rules: OlevelRule[], minCredits: number) {
  let best: OlevelCombination | null = null;
  for (const combo of combinations(usable, Math.max(1, maxSize))) {
    const evaluated = evaluateCombination(combo, rules, minCredits);
    if (better(evaluated, best)) best = evaluated;
  }
  return best;
}

export function evaluateOlevel(
  sittings: OlevelSittingInput[],
  requirement: {
    olevelRules: OlevelRule[];
    olevelMinCredits: number;
    olevelMaxSittings: number;
    acceptedBodies: ExamBody[];
  },
): OlevelEvaluation {
  const accepted = new Set(requirement.acceptedBodies);
  const released = sittings.filter((sitting) => sitting.status === 'RELEASED');
  const usable = released
    .filter((sitting) => accepted.has(sitting.body))
    .slice(0, MAX_SITTINGS_CONSIDERED);
  const excludedBodies = released.filter((sitting) => !accepted.has(sitting.body));
  const awaiting = sittings.filter((sitting) => sitting.status === 'AWAITING' && accepted.has(sitting.body));

  const best = bestOf(usable, requirement.olevelMaxSittings, requirement.olevelRules, requirement.olevelMinCredits);
  const bestUnlimited =
    usable.length > requirement.olevelMaxSittings
      ? bestOf(usable, usable.length, requirement.olevelRules, requirement.olevelMinCredits)
      : best;

  return { best, bestUnlimited, usable, excludedBodies, awaiting };
}

export function describeOlevelRule(rule: OlevelRule, subjectName: (code: string) => string) {
  if (rule.label) return rule.label;
  const names = rule.from.map(subjectName);
  const grade = describeMinGrade(rule.minGrade);
  if (rule.pick >= rule.from.length) {
    return `${names.join(', ')}: ${grade} in each`;
  }
  return `${rule.pick} of ${names.join(', ')}: ${grade}`;
}
