import { componentScheduleDeclarations } from '../component-schedule-declarations.js';
import { reconcileComponentSchedules } from '../component-schedule-tasks.js';
import { parseSkillMd } from '../skill.js';
import { toolPath } from '../../../skills/comm-bridge/scripts/tool-paths.js';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  assertComponentAdmission, upgradeOwnerIsLive, upgradeTransactionPath, withComponentAdmission,
} from './admission.js';
import { renderProgramNotice } from '../../../skills/comm-bridge/scripts/notice-language.js';
import { notifyOwner } from '../../../skills/comm-bridge/scripts/c4-owner-alert.js';
import { removeOwnedTree } from '../../../skills/comm-bridge/scripts/remove-owned-tree.js';
import { readZylosConfigOrThrow } from '../config.js';
import { serviceEnvironmentSnapshot, serviceStartEnvironment, componentPm2Environment } from '../pm2.js';
import { systemSendEnvironment } from '../../../skills/comm-bridge/scripts/c4-system-send-env.js';
import { commandDeclarations, commandEntryError, rebuildCommandEntries } from '../bin-entries.js';
import { recordedSource, updateComponentRegistry } from '../components.js';
import { notifyComponentUpgradeFailure } from '../upgrade-failure.js';
import { resumeSwitchSchedules } from './switch-schedules.js';
import { advance as advanceComponentOperation, readRecord as readComponentOperation } from './component-operation.js';
import { componentSandboxCommand } from './component-command.js';
import { reloadSandboxGateway } from './gateway-client.js';
import { sandboxGatewayRequest } from './gateway.js';
import { componentProfilePath } from './policy.js';
import { hashUpgradeProfile, readComponentProfile, validateComponentProfile, validateSandboxName } from './profile.js';
import { ensurePrivateDirectory, readBootId, readProcStat, readSandboxRun, removeSandboxRun, verifySandboxRunIdentity } from './run-record.js';
import { drainComponentRuns } from './upgrade-drain.js';
import { componentServiceMode, reconcilePublicWebRoutes } from './profile-control.js';

const exec = promisify(execFile);
const active = new Set();
const recoveryAlerts = new Map();
const restartGiveUpMs = 10 * 60_000;
const recoveryReminderMs = 24 * 60 * 60_000;
const phases = ['draining', 'pre_upgrade', 'switching', 'post_upgrade', 'probing', 'rollback', 'publishing', 'restoring'];
const copyOptions = { recursive: true, verbatimSymlinks: true, preserveTimestamps: true };
const missing = error => error.code === 'ENOENT';
const exists = file => !!fs.lstatSync(file, { throwIfNoEntry: false });

function syncDir(dir) {
  const fd = fs.openSync(dir, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function publish(file, bytes) {
  const temporary = file + '.' + randomUUID() + '.tmp';
  try {
    const fd = fs.openSync(temporary, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, bytes);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.renameSync(temporary, file);
    syncDir(path.dirname(file));
  } finally {
    try {
      fs.unlinkSync(temporary);
    } catch (error) {
      if (!missing(error)) throw error;
    }
  }
}

function publishJson(file, value) {
  publish(file, JSON.stringify(value) + '\n');
}

function rename(from, to) {
  fs.renameSync(from, to);
  syncDir(path.dirname(from));
  if (path.dirname(from) !== path.dirname(to)) syncDir(path.dirname(to));
}

function locations(root, name, opId) {
  validateSandboxName(opId);
  const file = upgradeTransactionPath(root, name);
  const base = path.join(path.dirname(file), name);
  const liveDir = path.join(root, '.claude/skills', name);
  const dataDir = path.join(root, 'components', name);
  return {
    file, receipt: base + '.restart', profile: componentProfilePath(root, name),
    registry: path.join(root, '.zylos/components.json'),
    liveDir, previousDir: liveDir + '.' + opId + '.prev', dataDir,
    stagingDir: path.join(root, '.zylos/staging', name + '-' + opId),
    dataSnapshot: base + '.' + opId + '.data',
    profileBackup: base + '.prev-profile.json',
    restoring: dataDir + '.' + opId + '.restore',
    discarded: dataDir + '.' + opId + '.discard',
  };
}

function validateServiceName(name) {
  if (name !== null && !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(name)) throw new Error('Invalid PM2 service name');
}

function readTransaction(root, name, file) {
  const txn = JSON.parse(fs.readFileSync(file, 'utf8'));
  const paths = locations(root, name, txn.opId);
  for (const key of ['stagingDir', 'liveDir', 'previousDir', 'dataDir', 'dataSnapshot', 'profileBackup']) {
    if (txn[key] !== paths[key]) throw new Error('Invalid component upgrade path ' + key);
  }
  if (txn.name !== name || !phases.includes(txn.phase) || (txn.kind !== undefined && txn.kind !== 'switch') ||
      !['oldProfileHash', 'newProfileHash'].every(key => /^[a-f0-9]{64}$/.test(txn[key]))) {
    throw new Error('Invalid component upgrade transaction');
  }
  validateServiceName(txn.previousServiceName);
  validateServiceName(txn.serviceName);
  validateServiceName(txn.restartService ?? null);
  return { txn, paths };
}

const pm2 = (root, args, env = process.env) => exec(toolPath('pm2'), args, {
  timeout: 30_000, env: { ...env, ZYLOS_DIR: root }, maxBuffer: 2 * 1024 * 1024,
});

export async function findService(root, service, name, runPm2 = (root, ...args) => pm2(root, args), { host = false, sandbox = !host } = {}) {
  const { stdout } = await runPm2(root, 'jlist');
  const matches = JSON.parse(stdout).filter(row => row.name === service);
  if (!matches.length) return;
  const [match] = matches;
  const mode = componentServiceMode(root, name, match);
  if (matches.length !== 1 || !(sandbox && mode === 'sandbox' || host && mode === 'host')) {
    throw new Error('PM2 service name belongs to another process: ' + service);
  }
  return match;
}

const hostService = { host: true };
const eitherService = { host: true, sandbox: true };

async function stopService(root, service, name, options) {
  if (service && await findService(root, service, name, undefined, options)) await pm2(root, ['stop', service]);
}

async function deleteHostService(root, service, name) {
  if (!service || !await findService(root, service, name, undefined, hostService)) return;
  await pm2(root, ['delete', service]);
  await pm2(root, ['save', '--force']);
}

async function startHostService(root, service, name, env) {
  if (await findService(root, service, name, undefined, eitherService)) await pm2(root, ['delete', service]);
  await pm2(root, ['start', path.join(root, 'pm2/ecosystem.config.cjs'), '--only', service, '--update-env'],
    env);
  const deadline = performance.now() + 30_000;
  do {
    const record = await findService(root, service, name, undefined, hostService);
    if (record?.pm2_env?.status === 'online') {
      await pm2(root, ['save']);
      return;
    }
    await sleep(250);
  } while (performance.now() < deadline);
  throw new Error('Host service did not become online: ' + service);
}

async function waitForManagedService(root, service, name) {
  const deadline = performance.now() + 30_000;
  const runDir = path.join(root, 'sandbox/run');
  let runningSince;
  let runnerPid;
  do {
    const serviceRecord = await findService(root, service, name);
    const files = await fs.promises.readdir(runDir).catch(error => {
      if (!missing(error)) throw error;
      return [];
    });
    let verified = false;
    for (const file of files) {
      if (!/^[a-z0-9][a-z0-9._-]{0,95}\.json$/.test(file)) continue;
      const record = await readSandboxRun(root, file.slice(0, -5)).catch(error => {
        if (!missing(error)) throw error;
      });
      if (record?.target === 'component:' + name && record.runnerPid === serviceRecord?.pid &&
          record.state === 'running' && (await verifySandboxRunIdentity(record)).runner === 'verified') {
        verified = true;
        if (runnerPid !== record.runnerPid) {
          runnerPid = record.runnerPid;
          runningSince = performance.now();
        }
        if (performance.now() - runningSince >= 5000) return;
        break;
      }
    }
    if (!verified) runnerPid = undefined;
    await sleep(250);
  } while (performance.now() < deadline);
  throw new Error('PM2 service did not become healthy: ' + service);
}

async function startService(root, service, name, env) {
  // Replace the process so PM2 cannot reuse a stale service entry or arguments.
  if (await findService(root, service, name)) await pm2(root, ['delete', service]);
  await pm2(root, ['start', path.join(root, 'pm2/ecosystem.config.cjs'), '--only', service, '--update-env'],
    env);
  await waitForManagedService(root, service, name);
  await pm2(root, ['save']);
}

function spawnUpgradeRun(root, txn, id, script, role) {
  const code = txn.phase === 'pre_upgrade' ? txn.stagingDir : txn.liveDir;
  const command = componentSandboxCommand(root, txn.name, code, script, [], { opId: txn.opId, id, role });
  if (!command) throw new Error('Component sandbox is unavailable during upgrade');
  const child = spawn(command.file, command.args, { detached: true, cwd: root, stdio: 'inherit' });
  const closed = new Promise(resolve => {
    child.once('error', error => resolve({ error }));
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  const result = { child, closed, outcome: null };
  closed.then(outcome => { result.outcome = outcome; });
  return result;
}

async function waitForHook(run, label, { hookTimeoutMs, hookWait }) {
  const controller = new AbortController();
  try {
    const outcome = await Promise.race([
      run.closed,
      hookWait(hookTimeoutMs, null, { signal: controller.signal }).then(() => {
        throw new Error('Component ' + label + ' hook timed out');
      }),
    ]);
    if (outcome.code !== 0) throw outcome.error ?? new Error('Component ' + label + ' hook failed');
  } finally { controller.abort(); }
}

export async function waitForUpgradeProbe(root, txn, id, run, {
  now = () => performance.now(), wait = sleep, readRun = readSandboxRun, verify = verifySandboxRunIdentity,
  probeGraceMs = 5000, probeTimeoutMs = 30_000,
} = {}) {
  const deadline = now() + probeTimeoutMs;
  let runningSince;
  while (now() < deadline) {
    if (run.outcome) throw run.outcome.error ?? new Error('Component exited during upgrade probe');
    const record = await readRun(root, id).catch(error => {
      if (!missing(error)) throw error;
    });
    if (record && (record.target !== 'component:' + txn.name || record.opId !== txn.opId ||
        record.runnerPid !== run.child.pid || record.state === 'failed')) {
      throw new Error('Component upgrade probe record is invalid');
    }
    if (record?.state === 'running' && (await verify(record)).runner === 'verified' && !run.outcome) {
      runningSince ??= now();
      if (now() - runningSince >= probeGraceMs) return;
    } else {
      runningSince = undefined;
    }
    await wait(100);
  }
  throw new Error('Component upgrade probe did not become healthy');
}

function dependencies({ notify = notifyOwner, ...overrides } = {}) {
  return {
    now: () => performance.now(),
    wallNow: Date.now,
    admission: withComponentAdmission, advanceComponentOperation, ownerIsLive: upgradeOwnerIsLive, boot: readBootId, stat: readProcStat,
    drain: (root, name) => drainComponentRuns(root, name, { release: async record => {
      await sandboxGatewayRequest(root, 'unregister', record.id);
      removeSandboxRun(root, record);
    } }),
    findService, stopService, startService, deleteHostService, startHostService,
    reload: reloadSandboxGateway, spawnRun: spawnUpgradeRun,
    probe: waitForUpgradeProbe, hookTimeoutMs: 60_000, hookWait: sleep,
    reconcile: reconcilePublicWebRoutes, notifyFailure: notifyComponentUpgradeFailure, log: console.error,
    alert: (message, audience = 'ops') => {
      const log = overrides.log ?? console.error;
      log(message);
      notify(message, { audience, readConfig: readZylosConfigOrThrow, log }).catch(log);
    },
    ...overrides,
  };
}

function advance(root, paths, txn, deps, phase, runId = null) {
  deps.admission(root, txn.name, () => {
    publishJson(paths.file, { ...txn, phase, runId });
    Object.assign(txn, { phase, runId });
  });
}

async function runHook(root, paths, txn, deps, phase, script) {
  const id = randomUUID();
  advance(root, paths, txn, deps, phase, id);
  await waitForHook(deps.spawnRun(root, txn, id, script), phase.replace('_', '-'), deps);
}

async function reloadProfile(root, txn, deps) {
  const result = await deps.reload(root, 'component:' + txn.name, { opId: txn.opId });
  if (result.status !== 200) throw new Error('Sandbox gateway could not load the component profile');
}

async function captureBackups(root, paths, txn, deps) {
  if (exists(paths.dataDir)) {
    const info = fs.lstatSync(paths.dataDir);
    if (!info.isDirectory()) throw new Error('Component data directory is invalid');
    await fs.promises.cp(paths.dataDir, paths.dataSnapshot, copyOptions);
  } else {
    await fs.promises.mkdir(paths.dataSnapshot, { mode: 0o700 });
  }
  publish(paths.profileBackup, fs.readFileSync(paths.profile));
  advance(root, paths, txn, deps, 'switching');
}

function writeRegistration(paths, txn, replacement) {
  if (!replacement) return;
  const registry = JSON.parse(fs.readFileSync(paths.registry, 'utf8'));
  if (!Object.hasOwn(registry, txn.name)) throw new Error('Component registration disappeared');
  if (hashUpgradeProfile(registry[txn.name]) !== hashUpgradeProfile(replacement)) {
    updateComponentRegistry({ set: { [txn.name]: replacement } }, paths.registry);
  }
}

async function restore(root, paths, txn, deps) {
  const switched = txn.phase !== 'draining';
  if (switched) advance(root, paths, txn, deps, 'restoring');
  await deps.stopService(root, txn.previousServiceName, txn.name, ...(txn.kind === 'switch' ? [eitherService] : []));
  await deps.drain(root, txn.name);
  if (!switched) return;
  // Each rename and copy can be replayed after a crash. The original
  // snapshot is kept intact until the gateway confirms the old profile.
  if (exists(paths.previousDir)) {
    removeOwnedTree(root, paths.liveDir);
    rename(paths.previousDir, paths.liveDir);
  }
  removeOwnedTree(root, paths.restoring);
  await fs.promises.cp(paths.dataSnapshot, paths.restoring, copyOptions);
  removeOwnedTree(root, paths.discarded);
  if (exists(paths.dataDir)) rename(paths.dataDir, paths.discarded);
  rename(paths.restoring, paths.dataDir);
  const backup = fs.readFileSync(paths.profileBackup);
  const profile = validateComponentProfile(JSON.parse(backup), { root, name: txn.name });
  if (hashUpgradeProfile(profile) !== txn.oldProfileHash) throw new Error('Previous component profile digest changed');
  publish(paths.profile, backup);
  deps.admission(root, txn.name, () => writeRegistration(paths, txn, txn.oldRegistration));
  try { if (txn.oldRegistration) rebuildCommandEntries(root); }
  catch (error) { deps.log(error.message); }
  await reloadProfile(root, txn, deps);
}

async function finishRestart(root, paths, txn, deps, serviceSnapshot) {
  // If the operator changed the component after reopening admissions, the
  // restart belongs to the newer state and must no longer be replayed.
  let actual;
  try { actual = hashUpgradeProfile(readComponentProfile(root, txn.name)); }
  catch (error) { if (!missing(error)) throw error; }
  let caddy;
  if (actual === txn.restartProfileHash && exists(paths.liveDir)) {
    try { caddy = await deps.reconcile(root, txn.name, txn.kind === 'switch' ? txn.opId : undefined); }
    catch (error) { caddy = { success: false, error: error.message }; }
    if (caddy?.error || caddy?.notice) {
      deps.log('Caddy routes for ' + txn.name + ': ' + (caddy.error || caddy.notice));
    }
    if (txn.restartService) {
      const host = txn.kind === 'switch' && txn.restartProfileHash === txn.oldProfileHash;
      const restart = host ? deps.startHostService : deps.startService;
      try {
        let snapshot = serviceSnapshot;
        if (snapshot === undefined) {
          const record = await deps.findService(root, txn.restartService, txn.name, undefined, host ? hostService : undefined);
          snapshot = record ? serviceEnvironmentSnapshot([record], txn.restartService) : null;
          if (!snapshot && txn.previousServiceName) {
            deps.log('Recovering ' + txn.restartService + ' with the gateway environment: PM2 service record is missing');
          }
        }
        const fallback = host ? componentPm2Environment() : systemSendEnvironment();
        const env = serviceStartEnvironment(snapshot, { fallback, host, overrides: { ZYLOS_DIR: root } });
        await restart(root, txn.restartService, txn.name, env);
      } catch (error) {
        const failedAt = deps.wallNow();
        if (txn.restartFailedAt == null) {
          try {
            publishJson(paths.receipt, { ...txn, restartFailedAt: failedAt });
          } catch (writeError) {
            deps.log('Could not record the first restart failure for ' + txn.name + ': ' + writeError.message);
          }
          throw error;
        }
        if (failedAt - txn.restartFailedAt < restartGiveUpMs) throw error;

        const service = txn.restartService;
        let stopped = true;
        try {
          await deps.stopService(root, service, txn.name, host ? hostService : undefined);
        } catch (stopError) {
          stopped = false;
          deps.log('Could not stop ' + service + ': ' + stopError.message);
        }
        deps.alert(renderProgramNotice({
          en: `The service for component ${txn.name} (${service}) failed to restart for 10 minutes. Restart retries have stopped. ` +
            (stopped ? 'The service is stopped. ' : 'The service could not be stopped. Ask your agent to first confirm whether it is still running. ') +
            'Once cleanup finishes, you can retry Core and component upgrades. Ask your agent to check the service logs and upgrade the component to a fixed version, then start the service again.',
          zh: `组件 ${txn.name} 的服务（${service}）连续 10 分钟未能重启，系统已停止重试。` +
            (stopped ? '服务已停止。' : '服务未能停止，请先让智能体确认服务是否仍在运行。') +
            '清理完成后，可以重试 Core 和组件升级。请让智能体检查服务日志并将组件升级到修复版本，然后重新启动服务。',
        }, { legacy: ['en'] }), 'user');
        const abandoned = { restartService: null, restartAbandonedAt: failedAt };
        publishJson(paths.receipt, { ...txn, ...abandoned });
        Object.assign(txn, abandoned);
      }
    }
  }
  for (const directory of [paths.previousDir, paths.stagingDir, paths.dataSnapshot, paths.restoring, paths.discarded]) {
    removeOwnedTree(root, directory);
  }
  unlinkIfPresent(paths.profileBackup);
  return caddy?.action === 'skipped' && caddy.success ? undefined : caddy;
}

function unlinkIfPresent(file) {
  try {
    fs.unlinkSync(file);
  } catch (error) {
    if (!missing(error)) throw error;
  }
}

async function finishReceipt(root, paths, txn, deps, serviceSnapshot) {
  let caddy;
  if (txn.rollbackNotice !== 'ready') {
    if (!txn.kind && !txn.rollbackNotice && txn.phase === 'publishing' && !txn.schedulesReconciled) {
      let reconciliationError;
      try {
        reconcileComponentSchedules(root, txn.name, componentScheduleDeclarations(parseSkillMd(paths.liveDir)));
      } catch (error) {
        reconciliationError = error;
      }
      txn = { ...txn, schedulesReconciled: true };
      publishJson(paths.receipt, txn);
      if (reconciliationError) {
        deps.alert('Component ' + txn.name + ' was upgraded, but scheduled tasks could not be reconciled: ' + reconciliationError.message);
      }
    }
    let remainingPausedTasks;
    if (txn.rollbackNotice === 'pending' && txn.kind === 'switch') {
      let paused;
      try {
        const operation = readComponentOperation(root, txn.name);
        if (operation?.opId === txn.opId) paused = operation.pausedTasks;
        if (paused?.ids.length) resumeSwitchSchedules(root, paused);
      } catch {
        remainingPausedTasks = paused?.ids;
        deps.log('Could not restore scheduled tasks for the interrupted switch of ' + txn.name);
      }
      try {
        deps.advanceComponentOperation(root, txn.name, txn.opId, {
          phase: 'failed', failure: 'SANDBOX_SWITCH_INTERRUPTED', rollback: 'succeeded',
          remainingPausedTasks,
        }, deps.admission);
      } catch {
        deps.log('Could not record interrupted sandbox switch for ' + txn.name);
      }
    }
    caddy = await finishRestart(root, paths, txn, deps, serviceSnapshot);
    if (txn.rollbackNotice === 'pending') {
      // Once the restart and cleanup complete, a retry only has to send the notice.
      txn = { ...txn, rollbackNotice: 'ready', remainingPausedTasks };
      publishJson(paths.receipt, txn);
    }
  }
  const acknowledge = () => {
    unlinkIfPresent(paths.receipt);
    syncDir(path.dirname(paths.receipt));
  };
  if (txn.rollbackNotice !== 'ready') {
    acknowledge();
    return caddy;
  }
  const current = txn.oldRegistration?.version ?? '?';
  try {
    await deps.notifyFailure({
      name: txn.name, current, latest: txn.newRegistration?.version ?? '?',
      code: txn.kind === 'switch' ? 'SANDBOX_SWITCH_INTERRUPTED' : 'UPGRADE_INTERRUPTED',
      rollback: 'succeeded', restoredVersion: current,
      ...(txn.remainingPausedTasks?.length && { pausedTasks: txn.remainingPausedTasks }),
    });
    // A crash after delivery but before this acknowledgement can repeat the notice.
    acknowledge();
  } catch {
    deps.log('Upgrade recovery notification or acknowledgement failed for ' + txn.name);
  }
  return caddy;
}

function clearAdmissionMarker(file) {
  fs.unlinkSync(file);
  syncDir(path.dirname(file));
}

function closeTransaction(root, paths, txn, restartService, restartProfileHash, deps) {
  deps.admission(root, txn.name, () => {
    // A receipt allows the ordinary PM2 entry point to start after the
    // admission marker is cleared, even if the coordinator dies in between.
    publishJson(paths.receipt, { ...txn, restartService, restartProfileHash });
    clearAdmissionMarker(paths.file);
  });
}

export async function commitComponentUpgrade(root, name, {
  kind, opId, stagingDir, targetProfile, checkEligibility, preUpgrade, postUpgrade, rollback,
  serviceScript, serviceName = serviceScript ? 'zylos-' + name : null, previousServiceName = serviceName,
  version, source, downloadResult, recovery = {},
}, overrides) {
  root = path.resolve(root);
  const deps = dependencies(overrides);
  const paths = locations(root, name, opId);
  if (path.resolve(stagingDir) !== paths.stagingDir) throw new Error('Invalid component upgrade staging directory');
  if (kind !== undefined && kind !== 'switch') throw new Error('Invalid component upgrade transaction kind');
  const switching = kind === 'switch';
  const target = validateComponentProfile(targetProfile, { root, name });
  const newProfileHash = hashUpgradeProfile(target);
  validateServiceName(serviceName);
  validateServiceName(previousServiceName);
  const previousService = previousServiceName
    ? await deps.findService(root, previousServiceName, name, ...(switching ? [undefined, hostService] : []))
    : null;
  const serviceSnapshot = previousService ? serviceEnvironmentSnapshot([previousService], previousServiceName) : null;
  if (serviceName && serviceName !== previousServiceName) await deps.findService(root, serviceName, name);
  const wasRunning = switching ? previousService?.pm2_env?.status === 'online' : !!previousService?.pid;
  const txn = deps.admission(root, name, () => {
    assertComponentAdmission(root, name, undefined, { operationId: switching ? opId : undefined });
    if (exists(paths.receipt)) throw new Error('A component upgrade restart is pending');
    if (checkEligibility() instanceof Promise) throw new Error('Component upgrade gate must be synchronous');
    const oldProfile = readComponentProfile(root, name);
    let oldRegistration, newRegistration;
    if (switching || version !== undefined || source !== undefined) {
      const registry = JSON.parse(fs.readFileSync(paths.registry, 'utf8'));
      if (!Object.hasOwn(registry, name)) throw new Error('Component registration disappeared');
      oldRegistration = registry[name];
      newRegistration = {
        ...oldRegistration, ...(version != null ? { version } : {}),
        ...(source ? { source: recordedSource(source, downloadResult) } : {}),
      };
      if (!switching) newRegistration.commandBins = commandDeclarations(paths.stagingDir) ?? {};
    }
    ensurePrivateDirectory(path.dirname(paths.file));
    const record = {
      name, opId, kind, ownerPid: process.pid, ownerPidStartTime: deps.stat(process.pid).startTime,
      bootId: deps.boot(), phase: 'draining', liveDir: paths.liveDir, previousDir: paths.previousDir,
      stagingDir: paths.stagingDir, dataDir: paths.dataDir, dataSnapshot: paths.dataSnapshot,
      profileBackup: paths.profileBackup, oldProfileHash: hashUpgradeProfile(oldProfile), newProfileHash,
      previousServiceName, serviceName, wasRunning, oldRegistration, newRegistration,
    };
    publishJson(paths.file, record);
    recovery.published = true;
    return record;
  });
  active.add(paths.file);
  try {
    try {
      await deps.stopService(root, previousServiceName, name, ...(switching ? [hostService] : []));
      await deps.drain(root, name);
      await captureBackups(root, paths, txn, deps);
      if (preUpgrade) {
        // The component data mount must also exist for a previously empty component.
        if (!exists(paths.dataDir)) fs.mkdirSync(paths.dataDir, { mode: 0o700 });
        await runHook(root, paths, txn, deps, 'pre_upgrade', preUpgrade);
        advance(root, paths, txn, deps, 'switching');
        await deps.drain(root, name);
      }
      rename(paths.liveDir, paths.previousDir);
      rename(paths.stagingDir, paths.liveDir);
      if (txn.oldProfileHash !== txn.newProfileHash) {
        publishJson(paths.profile, target);
        await reloadProfile(root, txn, deps);
      }
      if (postUpgrade) {
        await runHook(root, paths, txn, deps, 'post_upgrade', postUpgrade);
      }
      if (serviceScript) {
        const id = randomUUID();
        advance(root, paths, txn, deps, 'probing', id);
        await deps.probe(root, txn, id, deps.spawnRun(root, txn, id, serviceScript, 'service'));
        // The temporary wrapper has verified readiness. Quiesce it before
        // allowing the permanent service to acquire resources.
        advance(root, paths, txn, deps, 'switching');
        await deps.drain(root, name);
      }
      if (switching) await deps.deleteHostService(root, previousServiceName, name);
      if (txn.newRegistration) {
        advance(root, paths, txn, deps, 'publishing');
        deps.admission(root, name, () => writeRegistration(paths, txn, txn.newRegistration));
      }
    } catch (error) {
      recovery.rollback = 'failed';
      let hookFailed = false;
      if (rollback && ['post_upgrade', 'probing'].includes(txn.phase)) {
        try {
          // Revoke the failed run's admission before draining it and admitting rollback.
          advance(root, paths, txn, deps, 'rollback');
          await deps.drain(root, name);
          await runHook(root, paths, txn, deps, 'rollback', rollback);
        } catch (failure) {
          hookFailed = true;
          deps.alert('Component rollback hook failed for ' + name + ': ' + failure.message);
        }
      }
      try {
        await restore(root, paths, txn, deps);
        closeTransaction(root, paths, txn, wasRunning ? previousServiceName : null, txn.oldProfileHash, deps);
        await finishReceipt(root, paths, readTransaction(root, name, paths.receipt).txn, deps, serviceSnapshot);
      } catch (failure) {
        recovery.rollbackDetail = 'pending';
        deps.alert('Component upgrade recovery required for ' + name + ': ' + failure.message);
        throw new AggregateError([error, failure], 'Component upgrade failed and recovery is pending');
      }
      if (hookFailed) recovery.rollbackDetail = 'hook_failed';
      else recovery.rollback = 'succeeded';
      throw error;
    }
    closeTransaction(root, paths, txn, wasRunning || (!switching && !previousServiceName) ? serviceName : null, txn.newProfileHash, deps);
    let entryError;
    try { if (txn.newRegistration) rebuildCommandEntries(root); }
    catch (error) { entryError = commandEntryError(error); }
    const entryResult = entryError ? { commandEntryError: entryError } : {};
    let caddy;
    try { caddy = await finishReceipt(root, paths, readTransaction(root, name, paths.receipt).txn, deps, serviceSnapshot); }
    catch (error) {
      deps.alert('Component upgrade committed, but its service restart or cleanup is pending for ' + name + ': ' + error.message);
      return { opId, status: 'restart_pending', ...entryResult };
    }
    return { opId, status: 'upgraded', ...entryResult, ...(caddy && { caddy }) };
  } finally {
    active.delete(paths.file);
  }
}

export async function recoverComponentUpgrades(root, overrides) {
  root = path.resolve(root);
  const deps = dependencies(overrides);
  const directory = path.dirname(upgradeTransactionPath(root, 'placeholder'));
  const files = await fs.promises.readdir(directory).catch(error => {
    if (!missing(error)) throw error;
    return [];
  });
  const names = new Set(files.flatMap(file => {
    if (file.endsWith('.prev-profile.json') || !/^[a-z0-9][a-z0-9._-]{0,95}\.(?:json|restart)$/.test(file)) return [];
    return [file.slice(0, file.lastIndexOf('.'))];
  }));
  // A transaction or restart receipt can disappear between gateway polls.
  for (const file of recoveryAlerts.keys()) {
    if (path.dirname(file) === directory && !names.has(path.basename(file, '.json'))) recoveryAlerts.delete(file);
  }
  for (const name of names) {
    const file = upgradeTransactionPath(root, name);
    if (active.has(file)) continue;
    active.add(file);
    try {
      if (exists(file)) {
        const { txn, paths, closed } = deps.admission(root, name, () => {
          const snapshot = readTransaction(root, name, file);
          if (snapshot.txn.ownerPid !== process.pid && deps.ownerIsLive(snapshot.txn)) return {};
          if (exists(snapshot.paths.receipt)) {
            const receipt = readTransaction(root, name, snapshot.paths.receipt);
            if (receipt.txn.opId !== snapshot.txn.opId) throw new Error('Component upgrade receipt belongs to another operation');
            // The receipt was published before the coordinator could clear admission.
            clearAdmissionMarker(file);
            return { closed: true };
          }
          const claimed = {
            ...snapshot.txn, bootId: deps.boot(), ownerPid: process.pid,
            ownerPidStartTime: deps.stat(process.pid).startTime,
          };
          publishJson(file, claimed);
          return { txn: claimed, paths: snapshot.paths };
        });
        if (!txn && !closed) continue;
        if (!closed) {
          await restore(root, paths, txn, deps);
          closeTransaction(root, paths, { ...txn, rollbackNotice: 'pending' },
            txn.wasRunning ? txn.previousServiceName : null, txn.oldProfileHash, deps);
        }
      }
      const receipt = path.join(directory, name + '.restart');
      if (exists(receipt)) {
        const { txn, paths } = readTransaction(root, name, receipt);
        if (txn.ownerPid !== process.pid && deps.ownerIsLive(txn)) continue;
        try { if (txn.newRegistration) rebuildCommandEntries(root); }
        catch (error) { deps.log(error.message); }
        await finishReceipt(root, paths, txn, deps);
      }
      recoveryAlerts.delete(file);
    } catch (error) {
      // Keep retrying recovery on every poll. Only throttle the owner notification.
      const previous = recoveryAlerts.get(file);
      const now = deps.now();
      if (!previous || previous.message !== error.message || now - previous.sentAt >= recoveryReminderMs) {
        deps.alert('Component upgrade recovery is blocked for ' + name + ': ' + error.message);
        recoveryAlerts.set(file, { message: error.message, sentAt: now });
      }
    } finally {
      active.delete(file);
    }
  }
}
