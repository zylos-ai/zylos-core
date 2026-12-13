import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parse } from 'dotenv';
import { readZylosConfigOrThrow, ZYLOS_DIR } from '../config.js';
import { parseUpstreamProxy } from './egress.js';
import { startSandboxGateway } from './host-gateway.js';
import { dashboardBackend } from './gateway-backends.js';

import { c4HostRoutes } from './c4-host-routes.js';
import { componentOwnsGroup } from './c4-group-scope.js';
import { createComponentUpgrades, componentUpgradeAdmin, notifyComponentUpgradeApproval } from './component-upgrades.js';
import { sandboxGatewayNeeded } from './gateway-lifecycle.js';
import { notifyComponentUpgradeFailure } from '../upgrade-failure.js';
import { notifyComponentUpgradeSuccess } from '../upgrade-success.js';
import { recoverComponentUpgrades } from './upgrade-transaction.js';
import { notifyOwner, sendOwnerAlert } from '../../../skills/comm-bridge/scripts/c4-owner-alert.js';
import { systemSendEnvironment } from '../../../skills/comm-bridge/scripts/c4-system-send-env.js';

const execute = promisify(execFile);

try {
  const settings = await readFile(path.join(ZYLOS_DIR, '.env'), 'utf8').then(parse).catch(error => {
    if (error.code === 'ENOENT') return {};
    throw error;
  });
  const notify = preview => notifyComponentUpgradeApproval(preview, {
    execute: (file, args) => execute(file, args, { env: systemSendEnvironment(), timeout: 30000 }),
    notifyOwner: message => notifyOwner(message, { readConfig: readZylosConfigOrThrow, log: console.error }),
  });
  const upgrades = createComponentUpgrades(ZYLOS_DIR, {
    notify, notifyFailure: notifyComponentUpgradeFailure, notifySuccess: notifyComponentUpgradeSuccess,
  });
  const gateway = await startSandboxGateway({
    root: ZYLOS_DIR,
    proxy: parseUpstreamProxy(settings.PROXY ?? process.env.PROXY),
    dashboard: dashboardBackend(ZYLOS_DIR),
    hostRoutes: c4HostRoutes(ZYLOS_DIR, {
      requestUpgrade: upgrades.request,
      notifyOwner: (message, options) => notifyOwner(message, {
        readConfig: readZylosConfigOrThrow,
        sendAlert: (target, text) => sendOwnerAlert(target, text, options),
        log: () => console.error('Sandbox owner notice delivery attempt failed'),
      }),
    }),
    upgradeAdmin: componentUpgradeAdmin(upgrades),
    ownsGroup: componentOwnsGroup,
  });
  let recovering = false;
  let stopping = false;
  let cleanup;
  async function checkIdle() {
    if (cleanup || stopping || await sandboxGatewayNeeded(ZYLOS_DIR) || stopping) return;
    // PM2 terminates this service before delete returns. A separate process
    // must hold the lock and finish saving the startup list after that.
    const worker = spawn(process.execPath, [
      fileURLToPath(new URL('./gateway-idle.js', import.meta.url)), ZYLOS_DIR,
    ], { detached: true, stdio: 'ignore' });
    cleanup = worker;
    worker.once('error', () => {
      cleanup = undefined;
      console.error('Sandbox gateway idle check failed');
    });
    worker.once('close', code => {
      if (cleanup !== worker) return;
      cleanup = undefined;
      if (code !== 0) console.error('Sandbox gateway idle check failed');
    });
    worker.unref();
  }
  async function recover() {
    if (recovering) return;
    recovering = true;
    try {
      await recoverComponentUpgrades(ZYLOS_DIR);
      await upgrades.reapAbandonedStaging();
    } catch { console.error('Sandbox upgrade recovery failed'); }
    finally {
      try { await checkIdle(); }
      catch { console.error('Sandbox gateway idle check failed'); }
      recovering = false;
    }
  }
  void recover();
  const timer = setInterval(() => {
    upgrades.sweep();
    void recover();
  }, 5000);
  timer.unref();
  const stop = async () => {
    stopping = true;
    clearInterval(timer);
    upgrades.stop();
    try { await gateway.close(); }
    catch { process.exitCode = 1; }
    finally {
      // PM2's IPC channel can otherwise keep the service alive after close.
      if (process.connected) process.disconnect();
    }
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
} catch (error) {
  // A configured proxy URL may contain credentials.
  console.error('Sandbox gateway startup failed' + (error.code ? ' (' + error.code + ')' : ''));
  process.exitCode = 1;
}
