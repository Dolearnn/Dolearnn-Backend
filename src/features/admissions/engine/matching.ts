import type { SubjectRule } from './types';

/*
 * Subject rules overlap ("English" + "two of Physics, Chemistry, Mathematics"
 * + "one other science"), and one subject may only count once. That is a
 * bipartite matching between the places the rules ask for and the learner's
 * subjects, solved here with augmenting paths. With at most a dozen places it
 * is instant, and it always finds the assignment that fills the most places.
 */

export type RuleMatch = {
  rule: SubjectRule;
  /** The learner's subjects counted for this rule. */
  matched: string[];
  /** How many more subjects this rule still needs. */
  short: number;
};

export type MatchResult = {
  rules: RuleMatch[];
  satisfied: boolean;
};

/**
 * @param canFill says whether a learner subject may fill a place of the given
 *   rule (for O'Level rules this also checks the grade).
 */
export function matchRules<R extends SubjectRule>(
  rules: R[],
  subjects: string[],
  canFill: (rule: R, subject: string) => boolean = (rule, subject) => rule.from.includes(subject),
): { rules: Array<RuleMatch & { rule: R }>; satisfied: boolean } {
  const places: number[] = [];
  rules.forEach((rule, index) => {
    for (let i = 0; i < Math.max(0, rule.pick); i += 1) places.push(index);
  });

  const uniqueSubjects = Array.from(new Set(subjects));
  const placeOfSubject = new Map<string, number>();
  const subjectOfPlace: Array<string | null> = places.map(() => null);

  const tryPlace = (place: number, seen: Set<string>): boolean => {
    const rule = rules[places[place]];
    for (const subject of uniqueSubjects) {
      if (seen.has(subject) || !canFill(rule, subject)) continue;
      seen.add(subject);
      const holder = placeOfSubject.get(subject);
      if (holder === undefined || tryPlace(holder, seen)) {
        placeOfSubject.set(subject, place);
        subjectOfPlace[place] = subject;
        return true;
      }
    }
    return false;
  };

  places.forEach((_, place) => {
    tryPlace(place, new Set());
  });

  const result = rules.map((rule, index) => {
    const matched = places
      .map((ruleIndex, place) => (ruleIndex === index ? subjectOfPlace[place] : null))
      .filter((subject): subject is string => subject !== null);
    return { rule, matched, short: Math.max(0, rule.pick - matched.length) };
  });

  return { rules: result, satisfied: result.every((entry) => entry.short === 0) };
}

/** Total places filled across all rules (used to compare options). */
export function filledPlaces(match: MatchResult) {
  return match.rules.reduce((sum, entry) => sum + entry.matched.length, 0);
}
