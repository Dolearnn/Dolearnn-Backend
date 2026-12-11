import { PlanProduct } from '@prisma/client';
import { z } from 'zod';
import { AppError } from '../../lib/http';
import { prisma } from '../../lib/prisma';
import { learnerStageSchema } from '../student/student.schemas';

/*
 * The details a learner gives before paying (build plan P1-2). They are saved
 * on the learner's profile the moment the form is sent, before Paystack opens,
 * so an abandoned payment still leaves a department and a WhatsApp number to
 * follow up on.
 */

export const DEPARTMENTS = ['SCIENCE', 'ARTS', 'COMMERCIAL'] as const;

export const NIGERIAN_STATES = [
  'Abia', 'Adamawa', 'Akwa Ibom', 'Anambra', 'Bauchi', 'Bayelsa', 'Benue', 'Borno', 'Cross River', 'Delta',
  'Ebonyi', 'Edo', 'Ekiti', 'Enugu', 'FCT Abuja', 'Gombe', 'Imo', 'Jigawa', 'Kaduna', 'Kano', 'Katsina', 'Kebbi',
  'Kogi', 'Kwara', 'Lagos', 'Nasarawa', 'Niger', 'Ogun', 'Ondo', 'Osun', 'Oyo', 'Plateau', 'Rivers', 'Sokoto',
  'Taraba', 'Yobe', 'Zamfara',
] as const;

/**
 * A phone number in international form, or null when it cannot be one.
 * 0803 123 4567, 803 123 4567 and +234 803 123 4567 all become +2348031234567.
 */
export function normalisePhone(raw: string) {
  const text = raw.trim();
  const digits = text.replace(/\D/g, '');
  if (text.startsWith('+') || digits.startsWith('234')) {
    const full = digits.startsWith('2340') ? `234${digits.slice(4)}` : digits;
    if (full.startsWith('234')) return /^234[789]\d{9}$/.test(full) ? `+${full}` : null;
    return text.startsWith('+') && /^\d{8,15}$/.test(full) ? `+${full}` : null;
  }
  const local = digits.startsWith('0') ? digits.slice(1) : digits;
  return /^[789]\d{9}$/.test(local) ? `+234${local}` : null;
}

const phoneMessage = 'Enter a WhatsApp number like 0803 123 4567';
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullish()
    .transform((value) => value || null);

export const checkoutDetailsSchema = z
  .object({
    department: z.enum(DEPARTMENTS, { message: 'Choose your department: Science, Arts or Commercial' }),
    stage: learnerStageSchema.nullish().transform((value) => value ?? null),
    examYear: z.coerce.number().int().min(2026).max(2032).nullish().transform((value) => value ?? null),
    school: optionalText(120),
    state: z.enum(NIGERIAN_STATES).nullish().transform((value) => value ?? null),
    whatsapp: z.string().trim().min(1, 'Enter your WhatsApp number').max(30),
    parentWhatsapp: optionalText(30),
    under18: z.boolean(),
    guardianName: optionalText(80),
    guardianConsent: z.boolean().optional().default(false),
    // The plan the learner is about to pay for, if they came from a Pay button.
    plan: z.nativeEnum(PlanProduct).nullish().transform((value) => value ?? null),
  })
  .superRefine((input, context) => {
    if (!normalisePhone(input.whatsapp)) {
      context.addIssue({ code: 'custom', path: ['whatsapp'], message: phoneMessage });
    }
    if (input.parentWhatsapp && !normalisePhone(input.parentWhatsapp)) {
      context.addIssue({ code: 'custom', path: ['parentWhatsapp'], message: phoneMessage });
    }
    if (input.under18) {
      if (!input.guardianName) {
        context.addIssue({ code: 'custom', path: ['guardianName'], message: 'Enter the name of your parent or guardian' });
      }
      if (!input.parentWhatsapp) {
        context.addIssue({ code: 'custom', path: ['parentWhatsapp'], message: "Enter your parent or guardian's WhatsApp number" });
      }
      if (!input.guardianConsent) {
        context.addIssue({ code: 'custom', path: ['guardianConsent'], message: 'A parent or guardian must agree before you pay' });
      }
    }
  });

export type CheckoutDetailsInput = z.infer<typeof checkoutDetailsSchema>;

type DetailsRow = {
  department: string | null;
  whatsapp: string | null;
  under18: boolean | null;
  guardianConsentAt: Date | null;
};

/** What is still missing before this learner may pay; null when nothing is. */
export function detailsProblem(profile: DetailsRow | null) {
  if (!profile?.department) return 'Choose your department (Science, Arts or Commercial) before you pay.';
  if (!profile.whatsapp) return 'Add your WhatsApp number before you pay.';
  if (profile.under18 === null) return 'Tell us whether you are under 18 before you pay.';
  if (profile.under18 && !profile.guardianConsentAt) return 'A parent or guardian must agree before you pay.';
  return null;
}

const detailsSelect = {
  department: true,
  stage: true,
  examYear: true,
  school: true,
  state: true,
  whatsapp: true,
  parentWhatsapp: true,
  under18: true,
  guardianName: true,
  guardianConsentAt: true,
  checkoutDetailsAt: true,
  externalExams: true,
  subjectIds: true,
  examDate: true,
} as const;

async function view(userId: string) {
  const profile = await prisma.learnerProfile.upsert({
    where: { userId },
    create: { userId },
    update: {},
    select: detailsSelect,
  });
  const subjects = profile.subjectIds.length
    ? await prisma.subject.findMany({
        where: { id: { in: profile.subjectIds }, isActive: true },
        select: { id: true, name: true },
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      })
    : [];
  const { subjectIds: _subjectIds, ...details } = profile;
  return {
    ...details,
    // Pre-filled from the exam date given at onboarding.
    examYear: details.examYear ?? details.examDate?.getUTCFullYear() ?? null,
    subjects,
    complete: detailsProblem(profile) === null,
  };
}

export function getCheckoutDetails(userId: string) {
  return view(userId);
}

export async function saveCheckoutDetails(userId: string, input: CheckoutDetailsInput) {
  const existing = await prisma.learnerProfile.findUnique({
    where: { userId },
    select: { guardianConsentAt: true },
  });
  const now = new Date();
  const data = {
    department: input.department,
    ...(input.stage ? { stage: input.stage } : {}),
    examYear: input.examYear,
    school: input.school,
    state: input.state,
    whatsapp: normalisePhone(input.whatsapp),
    parentWhatsapp: input.parentWhatsapp ? normalisePhone(input.parentWhatsapp) : null,
    under18: input.under18,
    guardianName: input.under18 ? input.guardianName : null,
    // Consent keeps the time it was first given.
    guardianConsentAt: input.under18 ? existing?.guardianConsentAt ?? now : null,
    checkoutDetailsAt: now,
    ...(input.plan ? { checkoutPlan: input.plan } : {}),
  };
  await prisma.learnerProfile.upsert({ where: { userId }, create: { userId, ...data }, update: data });
  return view(userId);
}

/** Refuses a checkout until the learner's details are in. */
export async function assertDetailsComplete(userId: string) {
  const profile = await prisma.learnerProfile.findUnique({
    where: { userId },
    select: { department: true, whatsapp: true, under18: true, guardianConsentAt: true },
  });
  const problem = detailsProblem(profile);
  if (problem) throw new AppError(400, problem, 'DETAILS_NEEDED');
}
