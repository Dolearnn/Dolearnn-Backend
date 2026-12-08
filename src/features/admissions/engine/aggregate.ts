import { normaliseGrade } from './grades';

/*
 * Aggregate (screening) scores. Institutions publish different formulas, so
 * none is built in. An admin describes each institution's formula for a
 * session as weighted components, and this file applies it:
 *
 *   UTME_TOTAL     score / max × weight          e.g. UTME 50%: 280/400 × 50 = 35
 *   POST_UTME      score / its max × weight      e.g. Post-UTME 30%: 60/100 × 30 = 18
 *   OLEVEL_POINTS  points / (count × top) × weight
 *                  using the formula's own grade points, e.g. A1 = 4 … C6 = 2
 *
 * Total = sum of components (the weights add up to the formula's maximum),
 * then rounded as the formula says. Every step is returned in words so the
 * learner can follow the calculation.
 */

export type UtmeComponent = { key: string; label: string; input: 'UTME_TOTAL'; max: number; weight: number };
export type PostUtmeComponent = { key: string; label: string; input: 'POST_UTME'; max: number; weight: number };
export type OlevelComponent = {
  key: string;
  label: string;
  input: 'OLEVEL_POINTS';
  weight: number;
  /** How many subjects are scored. */
  count: number;
  /** Subjects that must be among them (e.g. English and Mathematics). */
  subjects: string[];
  /**
   * LISTED: only `subjects` are scored (count = subjects.length).
   * LISTED_PLUS_BEST: `subjects`, then the learner's best other grades up to `count`.
   */
  mode: 'LISTED' | 'LISTED_PLUS_BEST';
  /** Points per grade, e.g. { "A1": 6, "B2": 5, ... }. Grades not listed score 0. */
  gradePoints: Record<string, number>;
};

export type FormulaComponent = UtmeComponent | PostUtmeComponent | OlevelComponent;

export type Rounding = { mode: 'NONE' | 'ROUND' | 'FLOOR' | 'CEIL'; decimals: number };

export type FormulaInput = {
  name: string;
  maxScore: number;
  components: FormulaComponent[];
  rounding: Rounding;
};

export type AggregateInputs = {
  utmeTotal?: number | null;
  postUtme?: { score: number; maxScore: number } | null;
  /** Best grade per subject code, already combined across allowed sittings. */
  olevelGrades?: Record<string, string> | null;
};

export type AggregateStep = {
  key: string;
  label: string;
  /** e.g. "268 ÷ 400 × 50" */
  working: string;
  value: number | null;
  weight: number;
  missing?: string;
};

export type AggregateResult = {
  formulaName: string;
  maxScore: number;
  steps: AggregateStep[];
  /** Null when an input is missing. */
  total: number | null;
  /** The sum of the components that could be worked out. */
  partialTotal: number;
  missing: string[];
};

const EPSILON = 0.01;

function fmt(value: number) {
  return Number.isInteger(value) ? String(value) : String(Number(value.toFixed(3)));
}

export function applyRounding(value: number, rounding: Rounding) {
  const decimals = Math.min(4, Math.max(0, Math.trunc(rounding.decimals ?? 0)));
  const factor = 10 ** decimals;
  // Guard against 34.999999 style floating-point leftovers before rounding.
  const scaled = Number((value * factor).toFixed(6));
  switch (rounding.mode) {
    case 'ROUND':
      return Math.round(scaled) / factor;
    case 'FLOOR':
      return Math.floor(scaled) / factor;
    case 'CEIL':
      return Math.ceil(scaled) / factor;
    default:
      return Number(value.toFixed(4));
  }
}

/** Problems with a formula's set-up, for the admin form. Empty means valid. */
export function validateFormula(formula: FormulaInput): string[] {
  const problems: string[] = [];
  if (formula.components.length === 0) problems.push('Add at least one component.');
  const keys = new Set<string>();
  let weights = 0;
  for (const component of formula.components) {
    if (keys.has(component.key)) problems.push(`Component key "${component.key}" is used twice.`);
    keys.add(component.key);
    if (!(component.weight > 0)) problems.push(`${component.label}: the weight must be more than 0.`);
    weights += component.weight;
    if (component.input !== 'OLEVEL_POINTS' && !(component.max > 0)) {
      problems.push(`${component.label}: the maximum score must be more than 0.`);
    }
    if (component.input === 'OLEVEL_POINTS') {
      const points = Object.values(component.gradePoints);
      if (points.length === 0 || Math.max(...points) <= 0) {
        problems.push(`${component.label}: give points for at least one grade.`);
      }
      if (component.mode === 'LISTED' && component.subjects.length === 0) {
        problems.push(`${component.label}: list the subjects that are scored.`);
      }
      if (component.count < component.subjects.length || component.count < 1) {
        problems.push(`${component.label}: the number of subjects must cover the listed subjects.`);
      }
    }
  }
  if (Math.abs(weights - formula.maxScore) > EPSILON) {
    problems.push(`The weights add up to ${fmt(weights)}, but the maximum score is ${fmt(formula.maxScore)}.`);
  }
  return problems;
}

function olevelStep(component: OlevelComponent, grades: Record<string, string> | null | undefined): AggregateStep {
  const count = component.mode === 'LISTED' ? component.subjects.length : component.count;
  const top = Math.max(...Object.values(component.gradePoints));
  const pointsOf = (grade: string | undefined) => (grade ? component.gradePoints[normaliseGrade(grade)] ?? 0 : 0);

  if (!grades || Object.keys(grades).length === 0) {
    return { key: component.key, label: component.label, working: '', value: null, weight: component.weight, missing: "O'Level grades" };
  }

  const chosen: Array<{ subject: string; grade: string | undefined; points: number }> = component.subjects.map(
    (subject) => ({ subject, grade: grades[subject], points: pointsOf(grades[subject]) }),
  );
  const missingListed = chosen.filter((entry) => !entry.grade).map((entry) => entry.subject);

  if (component.mode === 'LISTED_PLUS_BEST') {
    const others = Object.entries(grades)
      .filter(([subject]) => !component.subjects.includes(subject))
      .map(([subject, grade]) => ({ subject, grade, points: pointsOf(grade) }))
      .sort((a, b) => b.points - a.points);
    for (const other of others) {
      if (chosen.length >= count) break;
      chosen.push(other);
    }
  }

  if (missingListed.length > 0) {
    return {
      key: component.key,
      label: component.label,
      working: '',
      value: null,
      weight: component.weight,
      missing: `O'Level grade for ${missingListed.join(', ')}`,
    };
  }
  if (chosen.length < count) {
    return {
      key: component.key,
      label: component.label,
      working: '',
      value: null,
      weight: component.weight,
      missing: `${count} O'Level subjects (only ${chosen.length} entered)`,
    };
  }

  const points = chosen.reduce((sum, entry) => sum + entry.points, 0);
  const possible = count * top;
  const value = (points / possible) * component.weight;
  const detail = chosen.map((entry) => `${entry.subject} ${entry.grade} = ${entry.points}`).join(', ');
  return {
    key: component.key,
    label: component.label,
    working: `(${detail}) → ${fmt(points)} of ${fmt(possible)} points; ${fmt(points)} ÷ ${fmt(possible)} × ${fmt(component.weight)}`,
    value,
    weight: component.weight,
  };
}

export function computeAggregate(formula: FormulaInput, inputs: AggregateInputs): AggregateResult {
  const steps: AggregateStep[] = formula.components.map((component) => {
    if (component.input === 'UTME_TOTAL') {
      if (inputs.utmeTotal === null || inputs.utmeTotal === undefined) {
        return { key: component.key, label: component.label, working: '', value: null, weight: component.weight, missing: 'UTME score' };
      }
      const score = Math.min(Math.max(inputs.utmeTotal, 0), component.max);
      return {
        key: component.key,
        label: component.label,
        working: `${fmt(score)} ÷ ${fmt(component.max)} × ${fmt(component.weight)}`,
        value: (score / component.max) * component.weight,
        weight: component.weight,
      };
    }
    if (component.input === 'POST_UTME') {
      const post = inputs.postUtme;
      if (!post || !(post.maxScore > 0)) {
        return { key: component.key, label: component.label, working: '', value: null, weight: component.weight, missing: 'Post-UTME score' };
      }
      const score = Math.min(Math.max(post.score, 0), post.maxScore);
      return {
        key: component.key,
        label: component.label,
        working: `${fmt(score)} ÷ ${fmt(post.maxScore)} × ${fmt(component.weight)}`,
        value: (score / post.maxScore) * component.weight,
        weight: component.weight,
      };
    }
    return olevelStep(component, inputs.olevelGrades);
  });

  const missing = steps.flatMap((step) => (step.missing ? [step.missing] : []));
  const partialTotal = steps.reduce((sum, step) => sum + (step.value ?? 0), 0);
  return {
    formulaName: formula.name,
    maxScore: formula.maxScore,
    steps: steps.map((step) => ({ ...step, value: step.value === null ? null : Number(step.value.toFixed(4)) })),
    total: missing.length === 0 ? applyRounding(partialTotal, formula.rounding) : null,
    partialTotal: Number(partialTotal.toFixed(4)),
    missing,
  };
}

/**
 * The Post-UTME score (out of `postUtmeMax`) the learner would need for their
 * aggregate to reach `target`, when everything except Post-UTME is known.
 * Returns null when the formula has no Post-UTME part or other inputs are missing.
 */
export function postUtmeNeeded(
  formula: FormulaInput,
  inputs: AggregateInputs,
  target: number,
  postUtmeMax = 100,
): { needed: number; possible: boolean; max: number } | null {
  const post = formula.components.find((component): component is PostUtmeComponent => component.input === 'POST_UTME');
  if (!post) return null;
  const others = computeAggregate(
    { ...formula, components: formula.components.filter((component) => component !== post) },
    inputs,
  );
  if (others.missing.length > 0) return null;
  const remaining = target - others.partialTotal;
  const needed = Math.max(0, (remaining / post.weight) * postUtmeMax);
  const rounded = Math.ceil(needed * 100) / 100;
  return { needed: rounded, possible: rounded <= postUtmeMax, max: postUtmeMax };
}
