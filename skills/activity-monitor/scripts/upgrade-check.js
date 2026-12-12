#!/usr/bin/env node
import { toolPath } from '../../comm-bridge/scripts/tool-paths.js';
/**
 * Standalone upgrade check — spawned by activity-monitor to avoid blocking
 * the main loop. Checks zylos-core and installed components for newer
 * versions on GitHub and writes what it found to the result file that
 * Dashboard reads. The daily run then enqueues a C4 control notification if
 * upgrades are available; `--no-notify` (Dashboard's "Check for updates")
 * writes the result file only.
 */

import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { isMainModule } from './is-main-module.js';
import { enqueueMachineControl } from './machine-control.js';

const ZYLOS_DIR = process.env.ZYLOS_DIR || path.join(os.homedir(), 'zylos');
const MONITOR_DIR = path.join(ZYLOS_DIR, 'activity-monitor');
const LOG_FILE = path.join(MONITOR_DIR, 'activity.log');
const COMPONENTS_JSON = path.join(ZYLOS_DIR, '.zylos', 'components.json');
export const RESULT_FILE_NAME = 'upgrade-check-result.json';
export const RESULT_VERSION = 1;
const RESULT_FILE = path.join(MONITOR_DIR, RESULT_FILE_NAME);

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

function getLatestTag(repo, currentVersion) {
  let output;
  try {
    output = execFileSync(toolPath('git'), [
      'ls-remote', '--tags', `https://github.com/${repo}.git`
    ], { encoding: 'utf8', stdio: 'pipe', timeout: 15000 }).trim();
  } catch (err) {
    const msg = err.stderr ? String(err.stderr).trim() : err.message;
    return { version: null, error: msg };
  }
  if (!output) return { version: null, error: 'no tags' };
  const versions = output.split('\n')
    .map(line => line.replace(/.*refs\/tags\//, '').replace(/\^{}$/, ''))
    .filter(name => /^v?\d+\.\d+\.\d+/.test(name))
    .map(name => name.replace(/^v/, ''))
    .filter(version => !version.includes('-'))
    .filter(version => currentVersion === undefined || version.split('.')[0] === currentVersion.replace(/^v/, '').split('.')[0])
    .filter((v, i, arr) => arr.indexOf(v) === i)  // deduplicate (annotated tags have ^{})
    .sort(compareSemver);
  if (versions.length === 0) return { version: null, error: currentVersion === undefined ? 'no semver tags' : null };
  return { version: versions[0], error: null };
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

/**
 * One check of zylos-core and every component with a repository and version. The result file is written on every
 * run (see references/upgrade-check.md); only `notify` runs enqueue the notification.
 */
export async function main({run=execFileSync,latestTag=getLatestTag,componentsFile=COMPONENTS_JSON,resultFile=RESULT_FILE,notify=true,now=()=>new Date(),enqueue=enqueueMachineControl,control=runC4Control,logger=log}={}) {
  const upgrades = [];
  let failures = 0;
  const result = { version: RESULT_VERSION, checkedAt: null, core: null, components: {}, failed: [] };
  const record = (current, latest) => ({ current: sanitizeVersion(current), latest: latest ? sanitizeVersion(latest) : null,
    updateAvailable: Boolean(latest) && compareSemver(String(current).replace(/^v/, ''), latest) > 0 });

  // Check zylos-core
  try {
    const coreVersion = run('zylos', ['--version'], {
      encoding: 'utf8', stdio: 'pipe', timeout: 5000
    }).trim();
    const latest = latestTag('zylos-ai/zylos-core', coreVersion);
    if (latest.error) {
      logger(`Upgrade check: failed to fetch zylos-core tag (${latest.error})`);
      failures++;
      result.failed.push('zylos-core');
    } else {
      result.core = record(coreVersion, latest.version);
      if (result.core.updateAvailable) upgrades.push(`zylos-core ${sanitizeVersion(coreVersion)} → ${sanitizeVersion(latest.version)}`);
    }
  } catch (err) {
    logger(`Upgrade check: failed to check core version (${err.message})`);
    failures++;
    result.failed.push('zylos-core');
  }

  // Check installed components
  try {
    if (fs.existsSync(componentsFile)) {
      const components = JSON.parse(fs.readFileSync(componentsFile, 'utf8'));
      for (const [name, info] of Object.entries(components)) {
        if (!info.repo || !info.version) continue;
        const latest = latestTag(info.repo);
        if (latest.error) {
          logger(`Upgrade check: failed to fetch ${name} tag (${latest.error})`);
          failures++;
          result.failed.push(name);
          continue;
        }
        result.components[name] = record(info.version, latest.version);
        if (result.components[name].updateAvailable) {
          upgrades.push(`${sanitizeVersion(name)} ${sanitizeVersion(info.version)} → ${sanitizeVersion(latest.version)}`);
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

  if (upgrades.length === 0) {
    logger(`Upgrade check: all components up to date${failures > 0 ? ` (${failures} check(s) failed)` : ''}`);
    return result;
  }
  if (!notify) {
    logger(`Upgrade check: ${upgrades.length} upgrade(s) found, not notified (check only) — ${upgrades.join(', ')}`);
    return result;
  }

  const content = `Component upgrades available: ${upgrades.join(', ')}. When the user next sends a message, mention these available upgrades and ask if they would like to upgrade.`;
  const queued = await enqueue([
    'enqueue', '--content', content, '--priority', '3', '--no-ack-suffix'
  ], {run:control});

  if (queued.ok) {
    const match = queued.output.match(/control\s+(\d+)/i);
    logger(`Upgrade check: ${upgrades.length} upgrade(s) found, notified via control id=${match?.[1] ?? '?'} — ${upgrades.join(', ')}`);
  } else {
    logger(`Upgrade check: notification enqueue failed: ${queued.output}`);
  }
  return result;
}

if (isMainModule(import.meta.url)) main({ notify: !process.argv.includes('--no-notify') }).catch(error=>{log(`Upgrade check failed: ${error.message}`);process.exitCode=1;});
