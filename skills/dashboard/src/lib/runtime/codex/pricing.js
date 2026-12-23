import { UNSUPPORTED } from '../contract.js';
import { loadCoreModule } from '../../core-modules.js';

const { pricingFor } = await loadCoreModule('model-catalog.js');
export default Object.freeze({
  id: 'codex',
  get defaultModelPrices() { return pricingFor('codex').pricing; },
  get serviceTiers() { return pricingFor('codex').serviceTiers; },
  fastMode: Object.freeze({ mode: 'service_tier', serviceTier: 'priority' }),
  legacyKeys: UNSUPPORTED,
});
