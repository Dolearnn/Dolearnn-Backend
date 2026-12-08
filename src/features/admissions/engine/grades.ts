import type { ExamBody } from './types';

/*
 * O'Level grades. WAEC, NECO and the GCE use A1 B2 B3 C4 C5 C6 D7 E8 F9;
 * NABTEB uses A1 A2 A3 C4 C5 C6 P7 P8 F9. Both map to the same 1–9 scale,
 * where a lower number is a better grade and 1–6 is a credit pass.
 */
const RANK: Record<string, number> = {
  A1: 1,
  B2: 2,
  A2: 2,
  B3: 3,
  A3: 3,
  C4: 4,
  C5: 5,
  C6: 6,
  D7: 7,
  P7: 7,
  E8: 8,
  P8: 8,
  F9: 9,
};

const STANDARD_GRADES = ['A1', 'B2', 'B3', 'C4', 'C5', 'C6', 'D7', 'E8', 'F9'] as const;
const NABTEB_GRADES = ['A1', 'A2', 'A3', 'C4', 'C5', 'C6', 'P7', 'P8', 'F9'] as const;

export const CREDIT_RANK = 6;

export function gradesFor(body: ExamBody): readonly string[] {
  return body === 'NABTEB' ? NABTEB_GRADES : STANDARD_GRADES;
}

export function normaliseGrade(grade: string) {
  return grade.trim().toUpperCase().replace(/\s+/g, '');
}

export function isValidGrade(body: ExamBody, grade: string) {
  return gradesFor(body).includes(normaliseGrade(grade));
}

/** 1 (best) to 9; null for anything that is not a grade. */
export function gradeRank(grade: string | null | undefined): number | null {
  if (!grade) return null;
  return RANK[normaliseGrade(grade)] ?? null;
}

export function isCredit(grade: string | null | undefined) {
  const rank = gradeRank(grade);
  return rank !== null && rank <= CREDIT_RANK;
}

/** True when `grade` is `minGrade` or better. */
export function meetsGrade(grade: string | null | undefined, minGrade: string) {
  const rank = gradeRank(grade);
  const needed = gradeRank(minGrade) ?? CREDIT_RANK;
  return rank !== null && rank <= needed;
}

/** The better of two grades (either may be missing). */
export function betterGrade(a: string | undefined, b: string | undefined) {
  if (!a) return b;
  if (!b) return a;
  return (gradeRank(a) ?? 99) <= (gradeRank(b) ?? 99) ? a : b;
}

/** Plain-English name for a minimum grade, for explanations. */
export function describeMinGrade(minGrade: string) {
  const rank = gradeRank(minGrade);
  if (rank === CREDIT_RANK) return 'a credit (C6 or better)';
  if (rank !== null && rank < CREDIT_RANK) return `${normaliseGrade(minGrade)} or better`;
  if (rank !== null) return `a pass (${normaliseGrade(minGrade)} or better)`;
  return normaliseGrade(minGrade);
}
