import { UNSUPPORTED } from '../contract.js';
import { modelPricesForRuntime } from '../../config.js';

const pricing = Object.freeze({
  id: 'agy',
  // Native model identifiers have no verified per-token price table.
  defaultModelPrices: Object.freeze({}),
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
