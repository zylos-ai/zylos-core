#!/usr/bin/env node
/**
 * Standalone upgrade check — spawned by activity-monitor to avoid blocking
 * the main loop. Checks zylos-core and installed components for newer
 * versions through the configured GitHub upstream or the installed Git source and writes the result file
 * Dashboard reads. The daily run then starts opted-in component upgrades
 * and enqueues reminders; `--no-notify` writes the result file only.
 */

import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { isMainModule } from './is-main-module.js';
import { enqueueMachineControl } from './machine-control.js';
import { loadCoreModule } from './core-modules.js';
import { durableJson } from './runtime-generation.js';

const ZYLOS_DIR = process.env.ZYLOS_DIR || path.join(os.homedir(), 'zylos');
const MONITOR_DIR = path.join(ZYLOS_DIR, 'activity-monitor');
const LOG_FILE = path.join(MONITOR_DIR, 'activity.log');
const COMPONENTS_JSON = path.join(ZYLOS_DIR, '.zylos', 'components.json');
export const RESULT_FILE_NAME = 'upgrade-check-result.json';
export const RESULT_VERSION = 1;
const RESULT_FILE = path.join(MONITOR_DIR, RESULT_FILE_NAME);
const NOTICES_FILE_NAME = 'upgrade-check-notices.json';
const AUTO_UPGRADE_REMINDER_GRACE_MS = 60 * 60 * 1000;

function resolveCommBridgeScript(fileName) {
  const prodPath = path.join(ZYLOS_DIR, '.claude', 'skills', 'comm-bridge', 'scripts', fileName);
  if (fs.existsSync(prodPath)) return prodPath;
  const devPath = path.join(import.meta.dirname, '..', '..', 'comm-bridge', 'scripts', fileName);
  if (fs.existsSync(devPath)) return devPath;
  return prodPath;
}

const C4_CONTROL_PATH = resolveCommBridgeScript('c4-control.js');

function log(message) {
  const timestamp = new Date().toISOString().replace('T', ' ').substring(0, 19);
  const line = `[${timestamp}] ${message}\n`;
  try {
    fs.appendFileSync(LOG_FILE, line);
  } catch { /* best effort */ }
}

function sanitizeVersion(v) {
  return String(v || '').replace(/[^a-zA-Z0-9._\-]/g, '').slice(0, 32);
}

function compareSemver(a, b) {
  const [aBase, aPre] = a.split(/-(.+)/);
  const [bBase, bPre] = b.split(/-(.+)/);
  const aParts = aBase.split('.').map(Number);
  const bParts = bBase.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const diff = (bParts[i] || 0) - (aParts[i] || 0);
    if (diff !== 0) return diff;
  }
  if (!aPre && bPre) return -1;
  if (aPre && !bPre) return 1;
  return 0;
}

function runC4Control(args) {
  try {
    const output = execFileSync('node', [C4_CONTROL_PATH, ...args], {
      encoding: 'utf8', stdio: 'pipe'
    }).trim();
    return { ok: true, output };
  } catch (err) {
    const stdout = err.stdout ? String(err.stdout).trim() : '';
    const stderr = err.stderr ? String(err.stderr).trim() : '';
    return { ok: false, output: stdout || stderr || err.message };
  }
}

// Replace the whole file at once, so a reader never sees a partly written result.
function writeResult(file, result) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(result, null, 2) + '\n');
    fs.renameSync(temporary, file);
  } catch (error) {
    try { fs.unlinkSync(temporary); } catch { /* Preserve the original error. */ }
    throw error;
  }
}

async function readComponentUpgradeMode(name, root) {
  const { readComponentProfile } = await loadCoreModule('sandbox/profile.js');
  let profile;
  try {
    profile = readComponentProfile(root, name);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (profile?.enabled) return profile.autoUpgrade === true ? 'sandbox' : null;
  const { resolveHostComponent, hostComponentGrants } = await loadCoreModule('sandbox/host-component.js');
  const identity = resolveHostComponent(name, { root });
  return hostComponentGrants(identity, { root }).autoUpgrade ? 'host' : null;
}

async function startHostUpgrade(name, root) {
  const { requestHostUpgrade } = await loadCoreModule('sandbox/host-upgrade-request.js');
  return requestHostUpgrade(name, { root });
}

async function startSandboxUpgrade(root, name, options) {
  const { ensureSandboxGateway } = await loadCoreModule('sandbox/gateway-lifecycle.js');
  const { requestSandboxUpgrade } = await loadCoreModule('sandbox/gateway-client.js');
  await ensureSandboxGateway(root);
  return requestSandboxUpgrade(root, name, options);
}

function readNotices(file, logger) {
  const components = Object.create(null);
  try {
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!state?.components || Object.getPrototypeOf(state.components) !== Object.prototype ||
        Object.values(state.components).some(entry => !entry || Object.getPrototypeOf(entry) !== Object.prototype ||
          ['autoStarted', 'notified'].some(key => Object.hasOwn(entry, key) && typeof entry[key] !== 'string'))) {
      throw new Error('Invalid notice state');
    }
    Object.assign(components, state.components);
  } catch (error) {
    if (error.code !== 'ENOENT') {
      logger(`Upgrade check: failed to read notice state (${error.code ?? 'invalid state'})`);
      return { components, writable: false };
    }
  }
  return { components, writable: true };
}

async function requestAutomaticUpgrade(name, mode, root, requestHost, requestSandbox) {
  try {
    const response = mode === 'sandbox'
      ? await requestSandbox(root, name, { automatic: true })
      : await requestHost(name, root);
    const started = mode === 'sandbox' ? response?.status === 202 : response?.phase === 'preparing';
    return { started, error: response?.code ?? response?.error };
  } catch (error) {
    return { started: false, error: error.code };
  }
}

async function notifyUpgrades(upgrades, {
  root, noticesFile, readAutoUpgrade, requestHost, requestSandbox, enqueue, control, logger, now,
}) {
  const { components, writable } = readNotices(noticesFile, logger);
  const reminders = [];
  for (const [name, record] of upgrades) {
    const notice = components[name] ?? {};
    let mode;
    if (name !== 'zylos-core') {
      try {
        mode = await readAutoUpgrade(name, root);
      } catch (error) {
        logger(`Upgrade check: failed to read autoUpgrade for ${name} (${error.code ?? 'invalid profile'})`);
      }
    }
    if (notice.autoStarted === record.latest) {
      const startedAt = typeof notice.autoStartedAt === 'string' ? Date.parse(notice.autoStartedAt) : NaN;
      if (now().getTime() - startedAt < AUTO_UPGRADE_REMINDER_GRACE_MS) continue;
    } else if (mode) {
      const { started, error } = await requestAutomaticUpgrade(name, mode, root, requestHost, requestSandbox);
      if (started) {
        components[name] = { ...notice, autoStarted: record.latest, autoStartedAt: now().toISOString() };
        continue;
      }
      logger(`Upgrade check: automatic upgrade for ${name} was not started (${error ?? 'unexpected response'})`);
      if (['UPGRADE_IN_PROGRESS', 'operation_in_progress'].includes(error)) continue;
    }
    if (notice.notified !== record.latest) reminders.push([name, record]);
  }

  if (reminders.length) {
    const versions = reminders.map(([name, { current, latest }]) => `${sanitizeVersion(name)} ${current} → ${latest}`);
    const content = `Component upgrades available: ${versions.join(', ')}. When the verified owner next sends a message, mention these available upgrades and ask if they would like to upgrade.`;
    try {
      const queued = await enqueue(['enqueue', '--content', content, '--priority', '3', '--no-ack-suffix'], { run: control });
      if (queued.ok) {
        for (const [name, { latest }] of reminders) components[name] = { ...components[name], notified: latest };
        const match = queued.output.match(/control\s+(\d+)/i);
        logger(`Upgrade check: ${reminders.length} upgrade(s) found, notified via control id=${match?.[1] ?? '?'} — ${versions.join(', ')}`);
      } else {
        logger(`Upgrade check: notification enqueue failed: ${queued.output}`);
      }
    } catch (error) {
      logger(`Upgrade check: notification enqueue failed: ${error.message}`);
    }
  }

  if (writable) {
    try {
      durableJson(noticesFile, { components });
    } catch (error) {
      logger(`Upgrade check: failed to write notice state (${error.code ?? error.message})`);
    }
  }
}

/**
 * One check of zylos-core and every eligible component with a version. The result file is written on every
 * run (format: docs/upgrade-check-result.md); only `notify` runs request upgrades and enqueue reminders.
 */
export async function main({
  run = execFileSync, latestTag, componentsFile = COMPONENTS_JSON, resultFile = RESULT_FILE,
  noticesFile = path.join(path.dirname(resultFile), NOTICES_FILE_NAME), notify = true, now = () => new Date(),
  enqueue = enqueueMachineControl, control = runC4Control, logger = log, root = ZYLOS_DIR,
  readAutoUpgrade = readComponentUpgradeMode, requestHost = startHostUpgrade, requestSandbox = startSandboxUpgrade,
} = {}) {
  let failures = 0;
  const result = { version: RESULT_VERSION, checkedAt: null, core: null, components: {}, failed: [], skipped: [] };
  const record = (current, latest) => ({ current: sanitizeVersion(current), latest: latest ? sanitizeVersion(latest) : null,
    updateAvailable: Boolean(latest) && compareSemver(String(current).replace(/^v/, ''), latest) > 0 });
  const markFailed = name => {
    failures++;
    result.failed.push(name);
  };

  if (!latestTag) {
    const { fetchLatestTagAsync, sanitizeError } = await loadCoreModule('github.js');
    try {
      const { prepareUpstreams, withUpstreamSnapshot } = await loadCoreModule('upstreams.js');
      const prepared = await prepareUpstreams({ zylosDir: root, warn: logger });
      latestTag = async (repo, currentVersion) => {
        const options = currentVersion === undefined
          ? undefined
          : { major: currentVersion.replace(/^v/, '').split('.')[0] };
        try {
          const version = await withUpstreamSnapshot(prepared, () => fetchLatestTagAsync(repo, options));
          return { version };
        } catch (error) {
          return { error: sanitizeError(error.message) };
        }
      };
    } catch (error) {
      logger(`Upgrade check: upstream unavailable (${sanitizeError(error.message)})`);
    }
  }

  // Check zylos-core
  if (!latestTag) {
    markFailed('zylos-core');
  } else {
    try {
      const coreVersion = run('zylos', ['--version'], {
        encoding: 'utf8', stdio: 'pipe', timeout: 5000
      }).trim();
      const latest = await latestTag('zylos-ai/zylos-core', coreVersion);
      if (latest.error) {
        logger(`Upgrade check: failed to fetch zylos-core tag (${latest.error})`);
        markFailed('zylos-core');
      } else {
        result.core = record(coreVersion, latest.version);
      }
    } catch (err) {
      logger(`Upgrade check: failed to check core version (${err.message})`);
      markFailed('zylos-core');
    }
  }

  // Check installed components
  try {
    if (fs.existsSync(componentsFile)) {
      const components = JSON.parse(fs.readFileSync(componentsFile, 'utf8'));
      for (const [name, info] of Object.entries(components)) {
        const gitSource = info.source?.type === 'git' ? info.source : null;
        const reason = gitSource?.refType === 'branch' ? 'branch'
          : !info.version ? 'missing-version'
          : !info.repo && gitSource?.refType !== 'tag' ? 'missing-repository'
          : null;
        if (reason) {
          result.skipped.push({ name, reason });
          continue;
        }
        try {
          let version;
          if (info.repo) {
            if (!latestTag) {
              markFailed(name);
              continue;
            }
            const latest = await latestTag(info.repo);
            if (latest.error) throw new Error(latest.error);
            version = latest.version;
          } else {
            const { fetchLatestGitTag } = await loadCoreModule('git-source.js');
            version = (await fetchLatestGitTag(gitSource.url))?.version;
          }
          result.components[name] = record(info.version, version);
        } catch (error) {
          logger(`Upgrade check: failed to fetch ${name} tag (${error.message})`);
          markFailed(name);
        }
      }
    }
  } catch (err) {
    logger(`Upgrade check: failed to read components (${err.message})`);
    failures++;
  }

  result.checkedAt = now().toISOString();
  try {
    writeResult(resultFile, result);
  } catch (err) {
    logger(`Upgrade check: failed to write the result file (${err.message})`);
    if (!notify) throw err;
  }

  const upgrades = [['zylos-core', result.core], ...Object.entries(result.components)]
    .filter(([, record]) => record?.updateAvailable);
  if (failures > 0) {
    const checked = Object.keys(result.components).length + Number(result.core !== null);
    const outcome = upgrades.length ? `${upgrades.length} upgrade(s) found` : 'no updates found';
    logger(`Upgrade check: ${checked} checked successfully, ${failures} failed, ${result.skipped.length} skipped. ${outcome} among successful checks.`);
  } else if (upgrades.length === 0) {
    logger('Upgrade check: all components up to date');
  }
  if (!notify) {
    if (upgrades.length) logger(`Upgrade check: ${upgrades.length} upgrade(s) found (check only)`);
    return result;
  }
  await notifyUpgrades(upgrades, { root, noticesFile, readAutoUpgrade, requestHost, requestSandbox, enqueue, control, logger, now });
  return result;
}

if (isMainModule(import.meta.url)) {
  process.env.ZYLOS_GH_RETRY_DELAY_MS ??= '';
  main({ notify: !process.argv.includes('--no-notify') }).catch(error => {
    log(`Upgrade check failed: ${error.message}`);
    process.exitCode = 1;
  });
}
