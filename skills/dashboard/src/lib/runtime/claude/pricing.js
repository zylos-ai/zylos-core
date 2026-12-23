import { UNSUPPORTED } from '../contract.js';
import { loadCoreModule } from '../../core-modules.js';

const { pricingFor } = await loadCoreModule('model-catalog.js');
const { pricing } = pricingFor('claude');

export default Object.freeze({
  id: 'claude',
  defaultModelPrices: pricing,
  serviceTiers: UNSUPPORTED,
  fastMode: Object.freeze({ mode: 'multiplier', defaultMultiplier: 6 }),
  legacyKeys: Object.freeze({ modelPrices: 'modelPrices', fastModeMultiplier: 'fastModeMultiplier' }),
});
