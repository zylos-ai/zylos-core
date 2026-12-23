import { UNSUPPORTED } from '../contract.js';
import { modelPricesForRuntime } from '../../config.js';
import { loadCoreModule } from '../../core-modules.js';

const { pricingFor } = await loadCoreModule('model-catalog.js');
const pricing = Object.freeze({
  id: 'agy',
  // AGY transcripts omit cache-write counts, so usageCost excludes cache writes.
  get defaultModelPrices() { return pricingFor('agy').pricing; },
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
