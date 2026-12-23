import { UNSUPPORTED } from '../contract.js';
import { loadCoreModule } from '../../core-modules.js';

const { pricingFor } = await loadCoreModule('model-catalog.js');
export default Object.freeze({
  id: 'claude',
  get defaultModelPrices() { return pricingFor('claude').pricing; },
  serviceTiers: UNSUPPORTED,
  fastMode: Object.freeze({ mode: 'multiplier', defaultMultiplier: 6 }),
  legacyKeys: Object.freeze({ modelPrices: 'modelPrices', fastModeMultiplier: 'fastModeMultiplier' }),
});
