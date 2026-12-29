import { toolPath, shellTool } from '../../skills/comm-bridge/scripts/tool-paths.js';
import { sandboxGatewayNeeded, stopSandboxGatewayIfIdle } from '../lib/sandbox/gateway-lifecycle.js';
import { describeOrigin, formatOriginDescription } from '../lib/origin-presence.js';
/**
 * Service management commands
 */

import { savePm2ProcessList } from '../lib/pm2-save.js';
import { execSync, execFileSync, spawnSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ZYLOS_DIR, SKILLS_DIR, readZylosConfigOrThrow } from '../lib/config.js';
import { bold, dim, green, red, yellow, cyan, success, error, warn, heading } from '../lib/colors.js';
import { commandExists } from '../lib/shell-utils.js';
import { componentServiceNames, deletePm2Process, getCoreEcosystemPath, restartFromEcosystem, restartManagedProcess } from '../lib/pm2.js';
import { alertTargetNotice, formatAlertTargetNotice } from '../lib/alert-target-notice.js';
import { systemSendEnvironment } from '../../skills/comm-bridge/scripts/c4-system-send-env.js';

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function buildPm2EnvFlags(envString) {
  if (!envString) return '';
  return envString
    .split(' ')
    .filter(Boolean)
    .map((entry) => `--env ${shellQuote(entry)}`)
    .join(' ');
}

export async function restartServicesWithDeps({
  restartFromEcosystemFn = restartFromEcosystem,
  restartManagedProcessFn = restartManagedProcess,
  getCoreEcosystemPathFn = getCoreEcosystemPath,
  execSyncFn = execSync,
  needed = sandboxGatewayNeeded,
  stopIfIdle = stopSandboxGatewayIfIdle,
  logSuccess = console.log,
  logError = console.error,
} = {}) {
  const services = ['activity-monitor', 'scheduler', 'c4-dispatcher'];
  if (await needed(ZYLOS_DIR)) services.unshift('sandbox-gateway');
  else await stopIfIdle(ZYLOS_DIR, { persist: false });
  const ecosystemPath = getCoreEcosystemPathFn();
  const fallbackServices = [];
  let saveNeeded = false;

  for (const name of services) {
    try {
      restartFromEcosystemFn([name], { ecosystemPath, stdio: 'inherit' });
      saveNeeded = true;
    } catch {
      try {
        restartManagedProcessFn(name, {
          ecosystemPath,
          stdio: 'inherit',
          fallbackToPlainRestartOnError: true,
        });
        fallbackServices.push(name);
        saveNeeded = true;
      } catch {
        if (saveNeeded) {
          savePm2ProcessList({save: () => execSyncFn(`${shellTool('pm2')} save 2>/dev/null`, { stdio: 'inherit' })});
        }
        logError(error('Failed to restart services'));
        return false;
      }
    }
  }

  if (saveNeeded) {
    savePm2ProcessList({save: () => execSyncFn(`${shellTool('pm2')} save 2>/dev/null`, { stdio: 'inherit' })});
  }
  if (fallbackServices.length > 0) {
    logSuccess(success(`Services restarted. Plain PM2 fallback used for: ${fallbackServices.join(', ')}.`));
  } else {
    logSuccess(success('Services restarted.'));
  }
  return true;
}

export function collectHostStatus({ exec = execFileSync, disk = () => fs.statfsSync(ZYLOS_DIR) } = {}) {
  const result = { services: null, disk: null };
  try {
    result.services = JSON.parse(exec(toolPath('pm2'), ['jlist'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000 }))
      .map(item => ({ name: item.name, status: item.pm2_env?.status ?? 'unknown' }));
  } catch { /* Host data is supplementary to the session projection. */ }
  try {
    const stat = disk();
    result.disk = { total: stat.blocks * stat.bsize, available: stat.bavail * stat.bsize };
  } catch { /* Keep partial status available. */ }
  return result;
}

export async function showStatus(args = [], { collect, host = collectHostStatus, resolveRuntime, load = () => import('../lib/status-view.js'), alertNotice = alertTargetNotice, configIssue } = {}) {
  const json = args.includes('--json');
  let result;
  if (args.some(arg => arg !== '--json') || args.filter(arg => arg === '--json').length > 1) {
    result = { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'Usage: zylos status [--json]', persisted: [] } };
  } else {
    try { result = { ok: true, data: await (collect || (await load()).collectStatus)() }; }
    catch (error) {
      let configurationIssue;
      try {
        const readIssue = configIssue ?? (await import('../lib/instance-config-status.js')).readInstanceConfigurationIssue;
        configurationIssue = readIssue();
      } catch { /* A failed status read still has its own error response. */ }
      result = { ok: false, error: { code: 'STATUS_UNAVAILABLE', message: error.message, persisted: [] },
        ...(configurationIssue ? { configurationIssue } : {}) };
    }
  }
  const configurationIssue = result.data?.configurationIssue ?? result.configurationIssue;
  if (json) {
    if (result.ok) {
      const data = result.data;
      result = { ...result, data: { ...data,
        readAt: new Date(data.readAt).toISOString(),
        runtimeHealth: Object.fromEntries(Object.entries(data.runtimeHealth).map(([runtime, record]) => [runtime,
          record.source === 'missing' ? { ...record, health: null, publicHealth: null } : record])),
      } };
    }
    console.log(JSON.stringify(result));
  }
  else {
    if (configurationIssue) console.log(configurationIssue.notice);
    if (!result.ok) console.error(`Error [${result.error.code}]: ${result.error.message}`);
    else {
      console.log(heading('Zylos Status'));
      console.log(`Session mode: ${result.data.sessionMode ?? 'single'}`);
      let targetRuntime = null;
      if (result.data.view === 'multi' || result.data.sessionMode === 'single') {
        try {
          targetRuntime = resolveRuntime ? await resolveRuntime('origin') : result.data.originHealthTarget?.runtime ?? null;
        } catch { /* Health cannot be attributed without a target. */ }
      }
      for (const row of [result.data.origin, ...result.data.groups]) {
        const description = row === result.data.origin && (result.data.view === 'multi' || result.data.sessionMode === 'single')
          ? describeOrigin({ ...result.data, targetRuntime, originCredential: result.data.originHealthTarget?.credential, originHealth: resolveRuntime ? undefined : result.data.originHealthTarget?.record ?? null, nowSec: Math.floor(result.data.readAt / 1000) }) : null;
        const message = description && formatOriginDescription(description, targetRuntime, result.data.originNeed);
        console.log(message ? `  origin: ${message}` : `  ${row.sessionGroup ?? 'single'}: ${row.presence} (${row.runtime ?? 'unknown'})`);
        if (row.status.valid) console.log(`    ${row.status.state}; idle: ${row.status.idleSeconds ?? 'unknown'}s`);
        if (row.error) console.error(`    ${row.error.message}`);
      }
      if (result.data.groupListError) console.error(`Groups unavailable: ${result.data.groupListError.message}`);
      for (const [runtime, health] of Object.entries(result.data.runtimeHealth)) console.log(`  ${runtime}: ${health.health ?? 'unknown'}`);
    }
    if (result.ok || configurationIssue) {
      const machine = host();
      console.log(heading('Services (PM2):'));
      if (machine.services === null) console.log('  unavailable');
      else if (!machine.services.length) console.log('  No services running');
      else for (const item of machine.services) console.log(`  ${item.name}: ${item.status}`);
      console.log(machine.disk ? `Disk: ${Math.round(machine.disk.available / 1024 ** 3)} GiB available / ${Math.round(machine.disk.total / 1024 ** 3)} GiB total` : 'Disk: unavailable');
      const notice = alertNotice();
      if (notice.kind !== 'ready') console.log(formatAlertTargetNotice(notice));
    }
  }
  if (!result.ok) process.exitCode = 1;
  return result;
}

export function showLogs(args) {
  const logType = args[0] || 'activity';

  const logFiles = {
    activity: path.join(ZYLOS_DIR, 'activity-log.txt'),
    scheduler: path.join(ZYLOS_DIR, 'scheduler-log.txt'),
    caddy: path.join(ZYLOS_DIR, 'http', 'caddy-access.log'),
  };

  if (logType === 'pm2') {
    const pm2 = spawn(toolPath('pm2'), ['logs', '--lines', '50'], { stdio: 'inherit' });
    pm2.on('close', () => process.exit(0));
    return;
  }

  const logFile = logFiles[logType];
  if (!logFile) {
    console.error(error(`Unknown log type: ${logType}`));
    console.log(dim('Available: activity, scheduler, caddy, pm2'));
    process.exit(1);
  }

  if (!fs.existsSync(logFile)) {
    console.log(error(`Log file not found: ${dim(logFile)}`));
    process.exit(1);
  }

  const tail = spawn('tail', ['-f', '-n', '50', logFile], { stdio: 'inherit' });
  tail.on('close', () => process.exit(0));
}

export async function startServices() {
  readZylosConfigOrThrow();
  console.log(heading('Starting Zylos services...'));

  // Prefer ecosystem.config.cjs — it has proper PATH, env vars, and component services.
  const ecosystemPath = getCoreEcosystemPath();
  if (fs.existsSync(ecosystemPath)) {
    try {
      // PM2 can retain the old executable path and environment for existing apps.
      for (const name of componentServiceNames(ecosystemPath)) deletePm2Process(name);
      execSync(`${shellTool('pm2')} start "${ecosystemPath}"`, { stdio: 'pipe', env: systemSendEnvironment() });
      await stopSandboxGatewayIfIdle(ZYLOS_DIR, { persist: false });
      savePm2ProcessList({save: () => execSync(`${shellTool('pm2')} save 2>/dev/null`, { stdio: 'pipe' })});
      console.log(`  ${success('Started services from ecosystem.config.cjs')}`);
      console.log(`\n${green('Services started.')} Run ${dim('"zylos status"')} to check.`);
      return;
    } catch (e) {
      console.log(`  ${warn('Ecosystem start failed, falling back to individual starts.')}`);
    }
  }

  // Fallback: start core services individually (no ecosystem.config.cjs available)
  const services = [
    { name: 'activity-monitor', script: path.join(SKILLS_DIR, 'self-maintenance', 'activity-monitor.js') },
    { name: 'scheduler', script: path.join(SKILLS_DIR, 'scheduler', 'scheduler.js'), env: `NODE_ENV=production ZYLOS_DIR=${ZYLOS_DIR}` },
    { name: 'c4-dispatcher', script: path.join(SKILLS_DIR, 'comm-bridge', 'scripts', 'c4-dispatcher.js') },
  ];

  if (await sandboxGatewayNeeded(ZYLOS_DIR)) {
    services.unshift({ name: 'sandbox-gateway', script: path.join(import.meta.dirname, '../lib/sandbox/gateway-service.js') });
  }
  const removedGateway = await stopSandboxGatewayIfIdle(ZYLOS_DIR, { persist: false });
  let started = 0;
  for (const svc of services) {
    if (!fs.existsSync(svc.script)) {
      console.log(`  ${warn(`${bold(svc.name)} ${dim('(not installed)')}`)}`);
      continue;
    }
    try {
      const envOpts = buildPm2EnvFlags(svc.env);
      const processOpts = svc.name === 'sandbox-gateway' ? '--no-treekill' : '';
      execSync(`${shellTool('pm2')} start ${shellQuote(svc.script)} --name ${shellQuote(svc.name)} ${envOpts} ${processOpts} 2>/dev/null`, { stdio: 'pipe', env: systemSendEnvironment() });
      console.log(`  ${success(bold(svc.name))}`);
      started++;
    } catch (e) {
      try {
        try { execSync(`${shellTool('pm2')} delete "${svc.name}" 2>/dev/null`, { stdio: 'pipe' }); } catch {}
        const envOpts = buildPm2EnvFlags(svc.env);
        const processOpts = svc.name === 'sandbox-gateway' ? '--no-treekill' : '';
        execSync(`${shellTool('pm2')} start ${shellQuote(svc.script)} --name ${shellQuote(svc.name)} ${envOpts} ${processOpts} 2>/dev/null`, { stdio: 'pipe', env: systemSendEnvironment() });
        console.log(`  ${success(`${bold(svc.name)} ${dim('(started after cleanup)')}`)}`);
        started++;
      } catch (e2) {
        console.log(`  ${error(`${bold(svc.name)} ${dim('(failed)')}`)}`);
      }
    }
  }

  if (started > 0 || removedGateway) {
    savePm2ProcessList({save: () => execSync(`${shellTool('pm2')} save --force 2>/dev/null`, { stdio: 'pipe' })});
  }
  if (started > 0) {
    console.log(`\n${green(started + ' services started.')} Run ${dim('"zylos status"')} to check.`);
  } else {
    console.log('\n' + warn('No services started.'));
  }
}

export function stopServices() {
  console.log(heading('Stopping Zylos services...'));
  const services = ['sandbox-gateway', 'activity-monitor', 'scheduler', 'c4-dispatcher'];
  try {
    execSync(`${shellTool('pm2')} stop ${services.join(' ')} 2>/dev/null || true`, { stdio: 'inherit' });
    console.log(success('Services stopped.'));
  } catch (e) {
    console.error(error('Failed to stop services'));
  }
}

export async function restartServices() {
  readZylosConfigOrThrow();
  console.log(heading('Restarting Zylos services...'));
  if (!await restartServicesWithDeps()) process.exitCode = 1;
}
