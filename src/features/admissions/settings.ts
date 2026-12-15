import { z } from 'zod';
import { AppError } from '../../lib/http';
import { prisma } from '../../lib/prisma';
import { createTtlCache } from '../../lib/ttl-cache';

/*
 * Admissions settings that change without a deploy: consultation fees and
 * rules, and the AI analyst's free daily allowance. Stored in AdmSetting as
 * one JSON row; anything not stored uses the default here.
 */

// What learners can open. CLOSED: the "coming soon" page and its sign-up form.
// DIRECTORY: universities, courses and requirements only (step A).
// OPEN: everything, including cut-offs, the calculator and advisers (step B).
export const launchStages = ['CLOSED', 'DIRECTORY', 'OPEN'] as const;
export type LaunchStage = (typeof launchStages)[number];

export const settingsSchema = z.object({
  launchStage: z.enum(launchStages),
  // Share of each paid consultation kept by DoLearnn, in percent.
  platformFeePercent: z.number().min(0).max(100),
  // Consultants choose their own price within these bounds (naira).
  minConsultationPrice: z.number().int().min(0),
  maxConsultationPrice: z.number().int().min(0),
  // An unpaid booking holds its slot for this long.
  holdMinutes: z.number().int().min(5).max(120),
  // Learners get a full refund when they cancel at least this long before.
  cancellationWindowHours: z.number().int().min(0).max(168),
  // Rescheduling closes this long before the session, and is allowed this often.
  rescheduleWindowHours: z.number().int().min(0).max(168),
  maxReschedules: z.number().int().min(0).max(10),
  // Learners cannot book a slot that starts sooner than this.
  minNoticeHours: z.number().int().min(0).max(168),
  // AI analyst messages per Lagos day for learners without Pro (0 turns the limit off).
  aiDailyMessagesFree: z.number().int().min(0).max(1000),
  aiDailyMessagesPro: z.number().int().min(0).max(5000),
});

export type AdmissionsSettings = z.infer<typeof settingsSchema>;

export const DEFAULT_SETTINGS: AdmissionsSettings = {
  launchStage: 'CLOSED',
  platformFeePercent: 20,
  minConsultationPrice: 0,
  maxConsultationPrice: 100_000,
  holdMinutes: 15,
  cancellationWindowHours: 24,
  rescheduleWindowHours: 12,
  maxReschedules: 2,
  minNoticeHours: 3,
  aiDailyMessagesFree: 15,
  aiDailyMessagesPro: 150,
};

const KEY = 'admissions';
const cache = createTtlCache<AdmissionsSettings>(60 * 1000);

export function getSettings(): Promise<AdmissionsSettings> {
  return cache.get(KEY, async () => {
    const row = await prisma.admSetting.findUnique({ where: { key: KEY } });
    const stored = settingsSchema.partial().safeParse(row?.value ?? {});
    return { ...DEFAULT_SETTINGS, ...(stored.success ? stored.data : {}) };
  });
}

export async function updateSettings(patch: Partial<AdmissionsSettings>, userId: string) {
  const current = await getSettings();
  const next = settingsSchema.parse({ ...current, ...patch });
  if (next.minConsultationPrice > next.maxConsultationPrice) {
    throw new AppError(400, 'The minimum consultation price cannot be above the maximum.');
  }
  await prisma.admSetting.upsert({
    where: { key: KEY },
    create: { key: KEY, value: next, updatedById: userId },
    update: { value: next, updatedById: userId },
  });
  cache.clear();
  return next;
}

/** Splits a price into the platform's fee and the consultant's earning. */
export function splitPrice(price: number, feePercent: number) {
  const platformFee = Math.round((price * feePercent) / 100);
  return { platformFee, consultantEarning: price - platformFee };
}
