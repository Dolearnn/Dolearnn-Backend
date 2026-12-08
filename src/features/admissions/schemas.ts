import { z } from 'zod';
import { gradeRank } from './engine/grades';
import type { FormulaComponent, Rounding } from './engine/aggregate';
import type { OlevelRule, SubjectRule } from './engine/types';

/* Shapes of the JSON stored in requirement and formula rows. */

const subjectCode = z.string().trim().toUpperCase().regex(/^[A-Z]{2,6}$/, 'Subject codes are 2–6 letters');

export const subjectRuleSchema = z.object({
  pick: z.number().int().min(1).max(9),
  from: z.array(subjectCode).min(1).max(30),
  label: z.string().trim().max(160).optional(),
});

export const olevelRuleSchema = subjectRuleSchema.extend({
  minGrade: z
    .string()
    .trim()
    .toUpperCase()
    .refine((grade) => gradeRank(grade) !== null, 'Use a grade such as C6'),
});

const checkPick = (rule: { pick: number; from: string[] }) => rule.pick <= rule.from.length;
export const utmeRulesSchema = z
  .array(subjectRuleSchema.refine(checkPick, 'A rule cannot pick more subjects than it lists'))
  .max(8)
  .refine((rules) => rules.reduce((sum, rule) => sum + rule.pick, 0) <= 4, 'The UTME has four subjects; the rules ask for more');
export const olevelRulesSchema = z
  .array(olevelRuleSchema.refine(checkPick, 'A rule cannot pick more subjects than it lists'))
  .max(10);

export function parseUtmeRules(value: unknown): SubjectRule[] {
  const parsed = utmeRulesSchema.safeParse(value);
  return parsed.success ? parsed.data : [];
}

export function parseOlevelRules(value: unknown): OlevelRule[] {
  const parsed = olevelRulesSchema.safeParse(value);
  return parsed.success ? parsed.data : [];
}

const componentBase = { key: z.string().trim().min(1).max(30), label: z.string().trim().min(1).max(80), weight: z.number().positive().max(1000) };

export const formulaComponentSchema = z.discriminatedUnion('input', [
  z.object({ ...componentBase, input: z.literal('UTME_TOTAL'), max: z.number().positive().max(1000) }),
  z.object({ ...componentBase, input: z.literal('POST_UTME'), max: z.number().positive().max(1000) }),
  z.object({
    ...componentBase,
    input: z.literal('OLEVEL_POINTS'),
    count: z.number().int().min(1).max(9),
    subjects: z.array(subjectCode).max(9),
    mode: z.enum(['LISTED', 'LISTED_PLUS_BEST']),
    gradePoints: z.record(z.string().trim().toUpperCase(), z.number().min(0).max(100)),
  }),
]);

export const roundingSchema = z.object({
  mode: z.enum(['NONE', 'ROUND', 'FLOOR', 'CEIL']),
  decimals: z.number().int().min(0).max(4),
});

export function parseComponents(value: unknown): FormulaComponent[] {
  const parsed = z.array(formulaComponentSchema).safeParse(value);
  return parsed.success ? (parsed.data as FormulaComponent[]) : [];
}

export function parseRounding(value: unknown): Rounding {
  const parsed = roundingSchema.safeParse(value);
  return parsed.success ? parsed.data : { mode: 'NONE', decimals: 2 };
}

export const verificationEnum = z.enum(['UNVERIFIED', 'VERIFIED', 'OFFICIAL', 'OUTDATED']);
export const examBodyEnum = z.enum(['WAEC', 'NECO', 'NABTEB', 'WAEC_GCE', 'NECO_GCE']);
export const institutionTypeEnum = z.enum(['UNIVERSITY', 'POLYTECHNIC', 'COLLEGE_OF_EDUCATION', 'MONOTECHNIC', 'OTHER']);
export const ownershipEnum = z.enum(['FEDERAL', 'STATE', 'PRIVATE']);
export const publishStatusEnum = z.enum(['DRAFT', 'PUBLISHED', 'ARCHIVED']);
export const cutoffKindEnum = z.enum([
  'NATIONAL_MINIMUM',
  'INSTITUTION_MINIMUM',
  'DEPARTMENTAL',
  'MERIT',
  'CATCHMENT',
  'ELDS',
  'SUPPLEMENTARY',
  'ADMITTED_LOWEST',
]);
export const scoreTypeEnum = z.enum(['UTME', 'AGGREGATE', 'POST_UTME']);
export const factKindEnum = z.enum(['FEES', 'ACCOMMODATION', 'POST_UTME', 'DIRECT_ENTRY', 'APPLICATION_PROCEDURE', 'CALENDAR', 'CONTACT', 'OTHER']);
export const announcementKindEnum = z.enum([
  'APPLICATION_OPEN',
  'POST_UTME_REGISTRATION',
  'SCREENING_DATE',
  'DEADLINE',
  'ADMISSION_LIST',
  'REQUIREMENT_CHANGE',
  'OTHER',
]);
export const sourceTypeEnum = z.enum(['OFFICIAL_WEBSITE', 'OFFICIAL_BROCHURE', 'JAMB', 'OFFICIAL_ANNOUNCEMENT', 'NEWS', 'OTHER']);
