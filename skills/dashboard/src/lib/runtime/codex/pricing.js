import { UNSUPPORTED } from '../contract.js';
import { loadCoreModule } from '../../core-modules.js';

const { pricingFor } = await loadCoreModule('model-catalog.js');
const { pricing, serviceTiers } = pricingFor('codex');

export default Object.freeze({
  id: 'codex',
  defaultModelPrices: pricing,
  serviceTiers,
  fastMode: Object.freeze({ mode: 'service_tier', serviceTier: 'priority' }),
  legacyKeys: UNSUPPORTED,
});
