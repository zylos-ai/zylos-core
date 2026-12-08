import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parse } from 'dotenv';
import { readZylosConfigOrThrow, ZYLOS_DIR } from '../config.js';
import { parseUpstreamProxy } from './egress.js';
import { startSandboxGateway } from './host-gateway.js';
import { dashboardBackend } from './gateway-backends.js';

import { c4HostRoutes } from './c4-host-routes.js';
import { componentOwnsGroup } from './c4-group-scope.js';
import { createComponentUpgrades, componentUpgradeAdmin } from './component-upgrades.js';
import { recoverComponentUpgrades } from './upgrade-transaction.js';
import { notifyOwner } from '../../../skills/comm-bridge/scripts/c4-owner-alert.js';

try {
  const settings = await readFile(path.join(ZYLOS_DIR, '.env'), 'utf8').then(parse).catch(error => {
    if (error.code === 'ENOENT') return {};
    throw error;
  });
  const notify = message => notifyOwner(message, { readConfig: readZylosConfigOrThrow, log: console.error });
  const upgrades = createComponentUpgrades(ZYLOS_DIR, { notify });
  const gateway = await startSandboxGateway({
    root: ZYLOS_DIR,
    proxy: parseUpstreamProxy(settings.PROXY ?? process.env.PROXY),
    dashboard: dashboardBackend(ZYLOS_DIR),
    hostRoutes: c4HostRoutes(ZYLOS_DIR, { requestUpgrade: upgrades.request }),
    upgradeAdmin: componentUpgradeAdmin(upgrades),
    ownsGroup: componentOwnsGroup,
  });
  let recovering = false;
  async function recover() {
    if (recovering) return;
    recovering = true;
    try {
      await recoverComponentUpgrades(ZYLOS_DIR);
      await upgrades.reapAbandonedStaging();
    } catch { console.error('Sandbox upgrade recovery failed'); }
    finally { recovering = false; }
  }
  void recover();
  const timer = setInterval(() => {
    upgrades.sweep();
    void recover();
  }, 5000);
  timer.unref();
  const stop = async () => {
    clearInterval(timer);
    upgrades.stop();
    try { await gateway.close(); }
    catch { process.exitCode = 1; }
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
} catch (error) {
  // A configured proxy URL may contain credentials.
  console.error('Sandbox gateway startup failed' + (error.code ? ' (' + error.code + ')' : ''));
  process.exitCode = 1;
}
