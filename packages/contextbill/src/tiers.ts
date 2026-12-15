import { normalizeModelId } from './cost.js';
import type { RawUsage } from './types.js';

/**
 * Prompt-length price tiers. Pure and Node-free, like `parse.ts`, which uses it.
 *
 * Some models price a whole REQUEST higher once its prompt crosses a threshold:
 * Claude Haiku 5.5 bills a request over 100,000 prompt tokens at $0.50/$2.50
 * instead of $0.10/$0.50, counting cache reads and cache writes in the prompt
 * (https://platform.claude.com/docs/en/about-claude/pricing, read 2026-12-14).
 * OpenAI bills a request over 272,000 at 2x input and 1.5x output, cached input
 * counted (https://developers.openai.com/api/docs/pricing, read 2026-12-14).
 * Usage is summed per model and day before it is priced, so the request size is
 * gone by then; the tier has to be decided here, per request, and carried on the
 * row. The parser has no price table, so the thresholds live in this file and
 * `tiers.test.ts` fails if one disagrees with `longPrompt.above` in prices.json.
 */
export const LONG_PROMPT_ABOVE: Readonly<Record<string, number>> = Object.freeze({
  'claude-haiku-5-5': 100_000,
  'gpt-5.5': 272_000,
  'gpt-5.6-sol': 272_000,
  'gpt-5.6-terra': 272_000,
  'gpt-5.6-luna': 272_000,
  'gpt-6-sol': 272_000,
  'gpt-6-luna': 272_000,
  'gpt-6-astra': 272_000,
  'gpt-6.1-sol': 272_000,
  'gpt-6.2-sol': 272_000,
  'gpt-6.2-astra': 272_000,
  'gpt-6.3-astra': 272_000,
});

/** Input-side tokens of one request: what the vendor counts as its prompt length. */
export function promptTokens(usage: RawUsage): number {
  return usage.input + usage.cacheRead + usage.cacheWrite;
}

/**
 * `'long'` when this single request crossed its model's threshold, else
 * undefined. Decide it on a message's collapsed usage (after its rewrites), never
 * on one streamed line: the first line of a message is usually a partial write.
 */
export function promptTier(model: string | null, usage: RawUsage): 'long' | undefined {
  if (model === null) return undefined;
  const above = LONG_PROMPT_ABOVE[normalizeModelId(model)];
  return above !== undefined && promptTokens(usage) > above ? 'long' : undefined;
}
