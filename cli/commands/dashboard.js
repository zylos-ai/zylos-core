import { toolPath } from '../../skills/comm-bridge/scripts/tool-paths.js';
import { execFileSync } from 'node:child_process';
import { ZYLOS_DIR } from '../lib/config.js';
import { printDashboardPassword } from '../lib/dashboard-access.js';
import { provisionDashboardAuth } from '../../skills/dashboard/src/lib/auth-provision.js';
import { clearDashboardSessions } from '../../skills/dashboard/src/lib/auth-sessions.js';

export async function dashboardCommand(args) {
  if (args.length === 0 || args.some(arg => ['--help', '-h'].includes(arg))) {
    console.log('Usage: zylos dashboard reset-password\nGenerate a new Dashboard password, show it once, restart a running Dashboard, and invalidate all signed-in browser and API sessions.');
    return;
  }
  if (args.length !== 1 || args[0] !== 'reset-password') throw new Error('Usage: zylos dashboard reset-password');
  const access = { zylosDir: ZYLOS_DIR, ...await provisionDashboardAuth(ZYLOS_DIR, { reset: true }) };
  let running, serviceConfirmed = false, sessionsCleared = false;
  try {
    const pid = execFileSync(toolPath('pm2'), ['pid', 'zylos-dashboard'], { encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    if (!/^\d*$/.test(pid)) throw new Error('Invalid process status');
    running = Number(pid) > 0;
    if (running) {
      execFileSync(toolPath('pm2'), ['restart', 'zylos-dashboard'], { timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'] });
    }
    serviceConfirmed = true;
  } catch {
    console.error('Dashboard password saved, but service status/restart could not be confirmed. Restart Dashboard first, then run "zylos dashboard reset-password" again to clear any sessions issued by the old process.');
    process.exitCode = 2;
  }
  try {
    // The old process can issue sessions until restart finishes. Clear them
    // afterwards so those last old-password sessions are revoked as well.
    clearDashboardSessions(ZYLOS_DIR);
    sessionsCleared = true;
  } catch {
    console.error('Dashboard password saved, but existing sessions could not be cleared. Fix the Dashboard database and run "zylos dashboard reset-password" again.');
    process.exitCode = 2;
  }
  if (serviceConfirmed && sessionsCleared) {
    if (running) console.log('Dashboard password updated and Dashboard restarted. All previous sessions were cleared.');
    else console.log('Dashboard password updated. All previous sessions were cleared. It takes effect the next time Dashboard starts.');
  }
  printDashboardPassword(access);
}
