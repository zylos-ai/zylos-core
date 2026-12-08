import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { ZYLOS_DIR } from './config.js';
import { savePm2ProcessList } from './pm2-save.js';
import { systemSendEnvironment } from '../../skills/comm-bridge/scripts/c4-system-send-env.js';

export function getCoreEcosystemPath() {
  return path.join(ZYLOS_DIR, 'pm2', 'ecosystem.config.cjs');
}

export function createPm2Helpers({
  exec = execSync,
  exists = fs.existsSync,
} = {}) {
  function restartFromEcosystem(names, {
    ecosystemPath = getCoreEcosystemPath(),
    stdio = 'pipe',
    save = false,
    replace = false,
  } = {}) {
    if (!ecosystemPath || !exists(ecosystemPath)) {
      throw new Error(`ecosystem config not found: ${ecosystemPath}`);
    }

    for (const name of names) {
      if (replace) {
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(name)) throw new Error('Invalid service name');
        try { exec(`pm2 delete "${name}" 2>/dev/null`, { stdio }); } catch {}
      }
      exec(`pm2 start "${ecosystemPath}" --only "${name}" --update-env 2>/dev/null`, { stdio, env: systemSendEnvironment() });
      if (replace) {
        const list = JSON.parse(exec('pm2 jlist 2>/dev/null', { encoding: 'utf8' }));
        if (!list.some(process => process.name === name)) throw new Error('PM2 did not create ' + name);
      }
    }

    // Persist only after every restart succeeded so callers don't save a
    // partially-updated PM2 process list.
    if (save) {
      savePm2ProcessList({save: () => exec('pm2 save 2>/dev/null', { stdio })});
    }
  }

  function restartManagedProcess(name, {
    ecosystemPath,
    stdio = 'pipe',
    save = false,
    fallbackToPlainRestartOnError = false,
    killTimeoutMs,
  } = {}) {
    if (killTimeoutMs !== undefined && (!Number.isSafeInteger(killTimeoutMs) || killTimeoutMs <= 0)) {
      throw new TypeError('Invalid PM2 kill timeout');
    }
    if (ecosystemPath && exists(ecosystemPath)) {
      try {
        restartFromEcosystem([name], { ecosystemPath, stdio, save });
        return;
      } catch (err) {
        if (!fallbackToPlainRestartOnError) {
          throw err;
        }
        try { exec(`pm2 delete "${name}" 2>/dev/null`, { stdio }); } catch {}
        restartFromEcosystem([name], { ecosystemPath, stdio, save });
        return;
      }
    }

    exec(`pm2 restart "${name}"${killTimeoutMs === undefined ? '' : ` --kill-timeout ${killTimeoutMs}`} 2>/dev/null`, { stdio });

    if (save) {
      savePm2ProcessList({save: () => exec('pm2 save 2>/dev/null', { stdio })});
    }
  }

  return { restartFromEcosystem, restartManagedProcess };
}

export const {
  restartFromEcosystem,
  restartManagedProcess,
} = createPm2Helpers();
