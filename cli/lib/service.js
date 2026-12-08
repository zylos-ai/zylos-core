/**
 * PM2 service management for components
 */

import { ZYLOS_DIR } from './config.js';
import { componentSandboxSelected } from './sandbox/component-command.js';
import { getCoreEcosystemPath, restartFromEcosystem } from './pm2.js';
import { savePm2ProcessList } from './pm2-save.js';
import { systemSendEnvironment } from '../../skills/comm-bridge/scripts/c4-system-send-env.js';
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';

/**
 * Register and start a PM2 service for a component.
 *
 * @param {object} opts
 * @param {string} opts.name - Service name (will be prefixed with "zylos-")
 * @param {string} opts.entry - Entry script path (relative to skillDir)
 * @param {string} opts.skillDir - Component's skill directory
 * @param {'pm2'} opts.type - Service type (only pm2 supported for now)
 * @returns {{ success: boolean, error?: string }}
 */
export function registerService({ name, entry, skillDir, type, declaredServiceName }) {
  if (type !== 'pm2') {
    return { success: false, error: `Unsupported service type: ${type}. Only "pm2" is supported.` };
  }

  const sandboxed = componentSandboxSelected(ZYLOS_DIR, name);
  const serviceName = sandboxed && declaredServiceName ? declaredServiceName : `zylos-${name}`;
  const scriptPath = path.resolve(skillDir, entry);

  if (!fs.existsSync(scriptPath)) {
    return { success: false, error: `Entry script not found: ${scriptPath}` };
  }

  try {
    if (sandboxed) {
      restartFromEcosystem([serviceName], { ecosystemPath: getCoreEcosystemPath(), replace: true, save: true });
      return { success: true };
    }
    // Stop existing service if running (ignore errors)
    try {
      execSync(`pm2 delete "${serviceName}" 2>/dev/null`, { stdio: 'pipe' });
    } catch {
      // Not running — fine
    }

    // Start service — prefer ecosystem.config.cjs if available
    const ecosystemPath = path.join(skillDir, 'ecosystem.config.cjs');
    if (fs.existsSync(ecosystemPath)) {
      execSync(`pm2 start "${ecosystemPath}"`, {
        stdio: 'pipe',
        timeout: 30000,
        env: systemSendEnvironment(),
      });
    } else {
      execSync(`pm2 start "${scriptPath}" --name "${serviceName}"`, {
        stdio: 'pipe',
        timeout: 30000,
        env: systemSendEnvironment(),
      });
    }

    // Save PM2 process list
    savePm2ProcessList({save: () => execSync('pm2 save 2>/dev/null', { stdio: 'pipe' })});

    return { success: true };
  } catch (err) {
    return { success: false, error: `Failed to start service: ${err.message}` };
  }
}
