import type Anthropic from '@anthropic-ai/sdk';

/*
 * US dollars per million tokens, from platform.claude.com/docs/en/about-claude/pricing
 * (checked 2026-12-14). Add a line when AI_MODEL or ADMISSIONS_AI_MODEL changes.
 */
type Price = { input: number; cacheWrite: number; cacheRead: number; output: number };
const PRICES: Record<string, Price> = {
  'claude-opus-5-5': { input: 4, cacheWrite: 5, cacheRead: 0.2, output: 20 },
  'claude-opus-5': { input: 5, cacheWrite: 6.25, cacheRead: 0.5, output: 25 },
  'claude-opus-4-8': { input: 5, cacheWrite: 6.25, cacheRead: 0.5, output: 25 },
  'claude-sonnet-5-5': { input: 2, cacheWrite: 2.5, cacheRead: 0.1, output: 10 },
  'claude-sonnet-5': { input: 2, cacheWrite: 2.5, cacheRead: 0.2, output: 10 },
  'claude-sonnet-4-6': { input: 3, cacheWrite: 3.75, cacheRead: 0.3, output: 15 },
};
// A model missing above is counted at the top price, so the limit stops early rather than late.
const UNKNOWN: Price = { input: 10, cacheWrite: 12.5, cacheRead: 1, output: 50 };

type Tokens = {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
};

/** Millionths of a dollar: tokens times dollars per million tokens. */
export function costMicros(model: string, usage: Tokens) {
  const price = PRICES[model] ?? UNKNOWN;
  return Math.ceil(
    usage.input_tokens * price.input +
      usage.output_tokens * price.output +
      (usage.cache_creation_input_tokens ?? 0) * price.cacheWrite +
      (usage.cache_read_input_tokens ?? 0) * price.cacheRead,
  );
}

/**
 * What one response cost, by model. When a fallback model answers, every try is
 * in `iterations` and the totals cover the last one only. A refused try that was
 * not billed is still counted: the API does not say which those are.
 */
export function responseCosts(response: Pick<Anthropic.Beta.BetaMessage, 'model' | 'usage'>) {
  const tries = response.usage.iterations?.length ? response.usage.iterations : [response.usage];
  const costs = new Map<string, number>();
  for (const attempt of tries) {
    const model = ('model' in attempt ? attempt.model : null) ?? response.model;
    costs.set(model, (costs.get(model) ?? 0) + costMicros(model, attempt));
  }
  return costs;
}
