import { runUpgradeRequest } from './upgrade-request-cli.js';
import { loadCoreModule } from './router/core-modules.js';

process.exitCode = await runUpgradeRequest(process.argv.slice(2), async () => {
  const { requestHostUpgrade } = await loadCoreModule('sandbox/host-upgrade-request.js');
  return requestHostUpgrade(process.env.ZYLOS_COMPONENT);
});
