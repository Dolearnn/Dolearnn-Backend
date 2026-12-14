import Anthropic from '@anthropic-ai/sdk';
import { env } from '../../config/env';
import { AppError } from '../../lib/http';
import { prisma } from '../../lib/prisma';
import { lagosDay } from '../quiz/quiz.service';
import { responseCosts } from './ai-prices';

/*
 * Every paid AI call goes through here: refused once the month's limit is
 * spent, and its cost written down when it comes back. Calls already running
 * when the limit is reached still finish, so a month can end a few cents over.
 */
export const AI_FEATURES = {
  RESULT_SUMMARY: { label: 'Result summaries', paused: 'AI summaries are paused until next month.' },
  EXPLANATION: {
    label: 'Explain with AI',
    paused: 'New AI explanations are paused until next month. The ones already written still open.',
  },
  ANALYST: { label: 'Admissions analyst', paused: 'The admissions analyst is paused until next month.' },
} as const;
export type AiFeature = keyof typeof AI_FEATURES;

export const DEFAULT_LIMIT_USD = 50;
export const WARN_PERCENT = 80;
const MICROS = 1_000_000;
const MONTHS_SHOWN = 6;

let client: Anthropic | null = null;

export function aiClient() {
  if (!env.ANTHROPIC_API_KEY) throw new AppError(503, 'AI is not switched on yet.');
  client ??= new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
  return client;
}

export async function getAiBudget(now = new Date()) {
  const month = lagosDay(now).slice(0, 7);
  const [settings, spent] = await Promise.all([
    prisma.aiSettings.findUnique({ where: { id: 'default' } }),
    prisma.aiUsageDay.aggregate({ where: { day: { startsWith: month } }, _sum: { costMicros: true } }),
  ]);
  const limitUsd = settings?.monthlyLimitUsd ?? DEFAULT_LIMIT_USD;
  const spentUsd = Number(spent._sum.costMicros ?? 0) / MICROS;
  return { month, limitUsd, spentUsd, reached: spentUsd >= limitUsd };
}

export async function assertAiBudget(feature: AiFeature) {
  if ((await getAiBudget()).reached) throw new AppError(503, AI_FEATURES[feature].paused, 'AI_LIMIT');
}

/** Never throws: the answer is already paid for, so the learner should get it. */
export async function recordAiUse(feature: AiFeature, response: Pick<Anthropic.Beta.BetaMessage, 'model' | 'usage'>, now = new Date()) {
  const day = lagosDay(now);
  try {
    for (const [model, cost] of responseCosts(response)) {
      await prisma.aiUsageDay.upsert({
        where: { day_feature_model: { day, feature, model } },
        create: { day, feature, model, calls: 1, costMicros: cost },
        update: { calls: { increment: 1 }, costMicros: { increment: cost } },
      });
    }
  } catch (error) {
    console.error(`Could not record the cost of an AI call (${feature}):`, (error as Error).message);
  }
}

/** One request: checked against the limit, sent, and its cost recorded. */
export async function askAi(feature: AiFeature, params: Anthropic.Beta.MessageCreateParamsNonStreaming) {
  const ai = aiClient();
  await assertAiBudget(feature);
  const response = await ai.beta.messages.create(params);
  await recordAiUse(feature, response);
  return response;
}

export async function saveAiLimit(monthlyLimitUsd: number) {
  await prisma.aiSettings.upsert({ where: { id: 'default' }, create: { monthlyLimitUsd }, update: { monthlyLimitUsd } });
}

const lastMonths = (month: string) => {
  const [year, number] = month.split('-').map(Number);
  return Array.from({ length: MONTHS_SHOWN }, (_, index) =>
    new Date(Date.UTC(year, number - 1 - (MONTHS_SHOWN - 1 - index), 1)).toISOString().slice(0, 7),
  );
};

export async function getAiSpendReport(now = new Date()) {
  const { month, limitUsd, spentUsd, reached } = await getAiBudget(now);
  const today = lagosDay(now);
  const months = lastMonths(month);
  const rows = await prisma.aiUsageDay.findMany({ where: { day: { gte: `${months[0]}-01` } } });
  const total = (list: typeof rows) => ({
    costUsd: list.reduce((sum, row) => sum + Number(row.costMicros), 0) / MICROS,
    calls: list.reduce((sum, row) => sum + row.calls, 0),
  });
  const thisMonth = rows.filter((row) => row.day.startsWith(month));
  return {
    enabled: Boolean(env.ANTHROPIC_API_KEY),
    month,
    limitUsd,
    spentUsd,
    reached,
    warnPercent: WARN_PERCENT,
    calls: total(thisMonth).calls,
    features: (Object.keys(AI_FEATURES) as AiFeature[]).map((feature) => ({
      feature,
      label: AI_FEATURES[feature].label,
      ...total(thisMonth.filter((row) => row.feature === feature)),
    })),
    days: Array.from({ length: Number(today.slice(8)) }, (_, index) => {
      const day = `${month}-${String(index + 1).padStart(2, '0')}`;
      return { day, ...total(thisMonth.filter((row) => row.day === day)) };
    }),
    months: months.map((key) => ({ month: key, ...total(rows.filter((row) => row.day.startsWith(key))) })),
  };
}
