import { shellTool } from '../../skills/comm-bridge/scripts/tool-paths.js';
/**
 * PM2 service management for components
 */

import { ZYLOS_DIR } from './config.js';
import { componentSandboxSelected } from './sandbox/component-command.js';
import {
  componentEcosystemServices, createPm2Helpers, getCoreEcosystemPath, hostComponentPm2Environment,
  serviceEnvironmentSnapshot, serviceStartEnvironment,
} from './pm2.js';
import { savePm2ProcessList } from './pm2-save.js';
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
 * @param {{ execSync?: Function, existsSync?: Function }} [deps] - Test seams for PM2 commands and file checks
 * @returns {{ success: boolean, error?: string }}
 */
export function registerService({ name, entry, skillDir, type, declaredServiceName }, deps = {}) {
  if (type !== 'pm2') {
    return { success: false, error: `Unsupported service type: ${type}. Only "pm2" is supported.` };
  }

  const exec = deps.execSync ?? execSync;
  const exists = deps.existsSync ?? fs.existsSync;
  const { deletePm2Process, readPm2List, restartFromEcosystem } = createPm2Helpers({ exec, exists });
  const sandboxed = componentSandboxSelected(ZYLOS_DIR, name);
  const serviceName = sandboxed && declaredServiceName ? declaredServiceName : `zylos-${name}`;
  const scriptPath = path.resolve(skillDir, entry);

  if (!exists(scriptPath)) {
    return { success: false, error: `Entry script not found: ${scriptPath}` };
  }

  try {
    const coreEcosystem = getCoreEcosystemPath();
    if (sandboxed) {
      restartFromEcosystem([serviceName], { ecosystemPath: coreEcosystem, replace: true, save: true });
      return { success: true };
    }
    // The Core ecosystem gives host component apps their ZYLOS_COMPONENT identity.
    const coreApps = componentEcosystemServices(coreEcosystem, name);
    if (coreApps.length > 0) {
      restartFromEcosystem(coreApps, { ecosystemPath: coreEcosystem, replace: true, save: true, host: true });
      return { success: true };
    }
    const snapshot = serviceEnvironmentSnapshot(readPm2List(), serviceName);
    const env = serviceStartEnvironment(snapshot, {
      fallback: hostComponentPm2Environment(name), overrides: { ZYLOS_COMPONENT: name }, host: true,
    });
    deletePm2Process(serviceName);

    // Start service — prefer ecosystem.config.cjs if available
    const ecosystemPath = path.join(skillDir, 'ecosystem.config.cjs');
    if (exists(ecosystemPath)) {
      exec(`${shellTool('pm2')} start "${ecosystemPath}"`, {
        stdio: 'pipe',
        timeout: 30000,
        env,
      });
    } else {
      exec(`${shellTool('pm2')} start "${scriptPath}" --name "${serviceName}"`, {
        stdio: 'pipe',
        timeout: 30000,
        env,
      });
    }

    // Save PM2 process list
    savePm2ProcessList({save: () => exec(`${shellTool('pm2')} save 2>/dev/null`, { stdio: 'pipe' })});

    return { success: true };
  } catch (err) {
    return { success: false, error: `Failed to start service: ${err.message}` };
  }
}
