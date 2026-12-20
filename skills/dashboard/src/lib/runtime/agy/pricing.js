import { UNSUPPORTED } from '../contract.js';
import { modelPricesForRuntime } from '../../config.js';

const pricing = Object.freeze({
  id: 'agy',
  // Standard API rates in USD per million tokens.
  // https://ai.google.dev/gemini-api/docs/pricing
  // https://platform.claude.com/docs/en/about-claude/pricing
  // Gemini cache writes are priced at 1.25 times input from 2027-01-12.
  // Claude's cacheCreation is the one-hour reference rate.
  // AGY transcripts omit cache-write counts, so usageCost excludes cache writes.
  defaultModelPrices: Object.freeze({
    'gemini-4-neon': { input: 3, output: 15, cacheRead: 0.15, cacheCreation: 3.75 },
    'gemini-4-carbon': { input: 4, output: 20, cacheRead: 0.20, cacheCreation: 5.00 },
    'gemini-4-hydrogen': { input: 1.50, output: 7.50, cacheRead: 0.075, cacheCreation: 1.875 },
    'gemini-helium': { input: 1.50, output: 7.50, cacheRead: 0.075, cacheCreation: 1.875 },
    'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.20, cacheCreation: 8 },
    'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.10, cacheCreation: 4 },
  }),
  serviceTiers: UNSUPPORTED,
  fastMode: UNSUPPORTED,
  legacyKeys: UNSUPPORTED,
});

export function usageCost(config, model, { input, cache_read, output, total_input }) {
  const prices = modelPricesForRuntime(config, pricing);
  const prefix = Object.keys(prices).filter(key => model.startsWith(key))
    .sort((a, b) => b.length - a.length)[0];
  if (prefix === undefined) return null;
  const base = prices[prefix];
  const rates = base.longContext && total_input > base.longContext.inputTokenThreshold ? base.longContext : base;
  return (input * rates.input + cache_read * rates.cacheRead + output * rates.output) / 1_000_000;
}

export default pricing;
