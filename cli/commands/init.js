import { optionalToolPath, toolPath, shellTool } from '../../skills/comm-bridge/scripts/tool-paths.js';
import { DEFAULT_RUNTIME, SUPPORTED_RUNTIMES, findRuntime, getRuntime, runtimeDisplayName, runtimeInstallPolicy } from '../lib/runtime/index.js';
import { UNSUPPORTED } from '../lib/runtime/contract.js';
import { writeCorePackageLocation } from '../lib/core-package-location.js';
import { migrateModelThresholds } from '../lib/model-rotation-thresholds.js';
import { applyDashboardRoute } from '../lib/dashboard-install.js';
import { printDashboardInfo, dashboardAccessAddress } from '../lib/dashboard-access.js';
import { DOMAIN_PATTERN } from '../lib/public-address.js';
import { provisionDashboardAuth } from '../../skills/dashboard/src/lib/auth-provision.js';
import { savePm2ProcessList } from '../lib/pm2-save.js';
import { ensurePm2LogRotate, describeLogRotateDefaults, logRotateFailureWarning } from '../lib/pm2-logrotate.js';
import { finalizeWebConsoleRemoval } from '../lib/web-console-finalize.js';
import { systemSendEnvironment } from '../../skills/comm-bridge/scripts/c4-system-send-env.js';
import { deployUpgradeBootstrap } from '../lib/upgrade-protection.js';
import { upgradeFailureMessage } from '../lib/upgrade-admission.js';
import { githubUrl } from '../lib/upstreams.js';
import { githubRequestSync } from '../lib/github-http.js';
import { isOfficialClaudeBaseUrl, isPrintableAsciiCredential } from '../lib/init-api-auth.js';
import { readZone1970Table } from '../lib/zone1970.js';
export { verifyApiKey, verifyCodexApiKey } from '../lib/init-api-auth.js';
/**
 * zylos init - Initialize Zylos environment
 *
 * Sets up the directory structure, checks prerequisites,
 * syncs Core Skills, deploys templates, and starts services.
 */

import fs from 'node:fs';
import { removeOwnedTree } from '../../skills/comm-bridge/scripts/remove-owned-tree.js';
import os from 'node:os';
import path from 'node:path';
import { parse as parseDotEnv } from 'dotenv';
import { createRequire } from 'node:module';
import { execSync, execFileSync, spawnSync, spawn } from 'node:child_process';
import { assertNoUpgrade } from '../lib/upgrade-block.js';
import { ZYLOS_DIR, SKILLS_DIR, CONFIG_DIR, COMPONENTS_DIR, LOCKS_DIR, COMPONENTS_FILE, BIN_DIR, HTTP_DIR, CADDYFILE, CADDY_BIN, getZylosConfig, readZylosConfigOrThrow, readSessionMode, updateZylosConfigLocked } from '../lib/config.js';
import { installationModes } from '../lib/installation-modes.js';
import { writeEnvFile } from '../lib/env.js';
import { generateManifest, saveMergeBaseline } from '../lib/manifest.js';
import { prompt, promptYesNo, promptChoice, promptSecret } from '../lib/prompts.js';
import { bold, dim, green, red, yellow, cyan, success, error, warn, heading } from '../lib/colors.js';
import { commandExists } from '../lib/shell-utils.js';
import {
  activateFreshSplitInstructions,
  refreshSplitInstructions,
  buildInstructionFile,
} from '../lib/runtime/instruction-builder.js';
import { deployManifestTemplate } from '../lib/runtime/tmux-env.js';
import { syncRuntimeHooks } from '../lib/sync-runtime-hooks.js';
import { runtimeHooksReady } from './runtime.js';
import { saveDefaultSecret, savedMetadata } from '../lib/credentials/api.js';
import { installGlobalPackage, isValidBaseUrl, credentialFilePermissionWarnings } from '../lib/runtime-setup.js';

// Source directories (shipped with zylos package)
const PACKAGE_ROOT = path.join(import.meta.dirname, '..', '..');
const CORE_SKILLS_SRC = path.join(PACKAGE_ROOT, 'skills');
const TEMPLATES_SRC = path.join(PACKAGE_ROOT, 'templates');

// Minimum Node.js version
const MIN_NODE_MAJOR = 20;
const MIN_NODE_MINOR = 20;

export function alwaysInstalledIds() {
  return SUPPORTED_RUNTIMES.filter(id => runtimeInstallPolicy(id) === 'always');
}

export async function installers() {
  const runtimes = await Promise.all(SUPPORTED_RUNTIMES.map(getRuntime));
  return Object.fromEntries(runtimes
    .filter(rt => rt.install.install !== UNSUPPORTED)
    .map(rt => [rt.id, () => rt.install.install()]));
}

export async function prepareInitRuntimeClis({
  runtimes = alwaysInstalledIds(),
  exists = async id => (await getRuntime(id)).identity.findExecutable() !== null,
  install,
  notice = async id => (await getRuntime(id)).install.installNotice,
} = {}) {
  install ??= await installers();
  const result = { completed: [], failed: [], installed: [], notices: [] };
  for (const runtime of runtimes) {
    try {
      if (!await exists(runtime)) {
        if (install[runtime] && runtimeInstallPolicy(runtime) === 'whenUsed') {
          process.stderr.write(`Installing ${runtimeDisplayName(runtime)} CLI (this can take a few minutes)…\n`);
        }
        if (!install[runtime] || !await install[runtime]() || !await exists(runtime)) {
          throw new Error('CLI installation failed or command not on PATH');
        }
        const message = await notice(runtime);
        result.installed.push(runtime);
        if (message !== UNSUPPORTED) result.notices.push({ runtime, message });
      }
      result.completed.push(`${runtime}.cli`);
    } catch (error) {
      result.failed.push({ item: `${runtime}.cli`, message: error.message });
    }
  }
  return result;
}

export async function installCliOnUse(rt, { prepare = prepareInitRuntimeClis } = {}) {
  if (rt.identity.findExecutable() !== null || runtimeInstallPolicy(rt.id) !== 'whenUsed') {
    return { attempted: false };
  }
  const result = await prepare({ runtimes: [rt.id] });
  if (result.failed.length) return { attempted: true, ok: false, message: result.failed[0].message };
  return { attempted: true, ok: true, notices: result.notices ?? [] };
}

export async function prepareInitRuntimeAssets({ runtimes = alwaysInstalledIds(), result = { completed: [], failed: [] },
  instruction = runtime => buildInstructionFile(runtime, { zylosDir: ZYLOS_DIR }),
  hooks, exists = fs.existsSync } = {}) {
  if (hooks === undefined) {
    hooks = Object.fromEntries(await Promise.all(runtimes.map(async id => {
      const rt = await getRuntime(id);
      const name = runtimeDisplayName(id);
      if (rt.hooks.syncPolicy === 'opted-in') {
        return [id, () => rt.hooks.sync({ zylosDir: ZYLOS_DIR })];
      }
      if (rt.hooks.trust !== UNSUPPORTED) {
        return [id, async () => {
          try { await rt.hooks.trust({ zylosDir: ZYLOS_DIR }); }
          catch (error) {
            // Init does not start the runtime; each launch repeats the trust step.
            throw new Error(`${error.message.replace(/\.+$/, '')}. ${name} will not start until hook trust succeeds; each ${name} launch tries it again.`, { cause: error });
          }
        }];
      }
      return [id, async () => {
        if (!(await runtimeHooksReady(id)).ready) throw new Error(`${name} hooks/instructions not ready`);
      }];
    })));
  }
  for (const runtime of runtimes) {
    for (const [item, prepare] of [['instructions', () => {
      const file = instruction(runtime);
      if (!exists(file)) throw new Error('Instruction file unavailable; run zylos migrate-instructions');
    }], ['hooks', hooks[runtime]]]) {
      try { await prepare(); result.completed.push(`${runtime}.${item}`); }
      catch (error) { result.failed.push({ item: `${runtime}.${item}`, message: error.message }); }
    }
  }
  return result;
}

export function reportInitPreparation(result, log = console.log) {
  if (result.failed.length) log('Runtime preparation partially completed (部分完成).');
  for (const item of result.completed) log(`  Completed: ${item}`);
  for (const { item, message } of result.failed) log(`  Failed: ${item}: ${message}`);
  for (const { runtime, message } of result.notices ?? []) log(`  Note: ${runtime}: ${message}`);
}

export function runInitNativeLogin(command, args, { spawn = spawnSync, exit = code => process.exit(code) } = {}) {
  const result = spawn(command, args, { stdio: 'inherit' });
  if (result.signal || result.status === 130) exit(130);
  return result;
}

export async function ensureInitMemoryMigration({ freshInstall = false,
  load = () => import('../lib/memory-migration.js'), warn = console.error } = {}) {
  const { createMigration } = await load();
  const status = await createMigration().ensure({ createdBy: 'init', freshInstall });
  if (status.state === 'unreadable') warn('Warning [RECORD_UNREADABLE]: migration record is unreadable; existing record preserved.');
  return status;
}

/**
 * Read service names from the deployed ecosystem.config.cjs.
 * Single source of truth — no hardcoded list needed.
 */
export function getCoreServiceNames() {
  const ecosystemPath = path.join(ZYLOS_DIR, 'pm2', 'ecosystem.config.cjs');
  if (!fs.existsSync(ecosystemPath)) return [];
  const require = createRequire(import.meta.url);
  // Clear cache so re-reads pick up updates from deployTemplates()
  delete require.cache[ecosystemPath];
  const ecosystem = require(ecosystemPath);
  return ecosystem.apps.map((app) => app.name);
}

// ── Prerequisite checks ─────────────────────────────────────────

function checkNodeVersion() {
  const version = process.version;
  const parts = version.slice(1).split('.').map(Number);
  const ok = parts[0] > MIN_NODE_MAJOR ||
    (parts[0] === MIN_NODE_MAJOR && parts[1] >= MIN_NODE_MINOR);
  return { version, ok, required: `>=${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}.0` };
}

function installSystemPackage(pkg) {
  const platform = process.platform;
  const sudo = process.getuid?.() === 0 ? '' : 'sudo ';

  if (platform === 'darwin') {
    try {
      execSync(`brew install ${pkg}`, { stdio: 'pipe', timeout: 120000 });
      return true;
    } catch {
      return false;
    }
  }

  // Linux: try apt-get first, then yum
  const cmds = [
    [`${sudo}apt-get update`, `${sudo}apt-get install -y ${pkg}`],
    [`${sudo}yum install -y ${pkg}`],
  ];

  for (const sequence of cmds) {
    try {
      for (const cmd of sequence) {
        execSync(cmd, { stdio: 'pipe', timeout: 120000 });
      }
      return true;
    } catch {
      // Try next
    }
  }
  return false;
}

/**
 * Ensure ~/.local/bin is in the user's shell profile.
 * Detects shell from $SHELL and writes to the appropriate rc file.
 * Returns the profile path if modified, null otherwise.
 */
function ensureLocalBinInProfile() {
  const homedir = os.homedir();
  const shell = (process.env.SHELL || '').split('/').pop();
  const pathLine = 'export PATH="$HOME/.local/bin:$PATH"';

  // Map shell to profile file
  const profileMap = {
    zsh: '.zshrc',
    bash: '.bashrc',
    fish: null, // fish uses different syntax
    sh: '.profile',
  };

  const profileName = profileMap[shell] || '.profile';
  if (!profileName) return null; // unsupported shell (fish)

  const profilePath = path.join(homedir, profileName);

  // Check if already present
  try {
    const content = fs.readFileSync(profilePath, 'utf8');
    if (content.includes('.local/bin')) return null; // already there
  } catch {
    // File doesn't exist — we'll create it
  }

  try {
    fs.appendFileSync(profilePath, `\n# Added by zylos init\n${pathLine}\n`);
    return `~/${profileName}`;
  } catch {
    return null;
  }
}

/**
 * Save the current shell PATH to .env so PM2 services can use it.
 * Updates SYSTEM_PATH= line if exists, appends if not.
 */
function saveSystemPath(envPath) {
  const currentPath = process.env.PATH || '';
  // Deduplicate PATH entries before saving — prevents bloat when zylos init
  // runs while PM2 is already live (process.env.PATH may already contain
  // the previous ENHANCED_PATH from ecosystem.config.cjs).
  const dedupedPath = [...new Set(currentPath.split(':').filter(Boolean))].join(':');
  let content = '';
  try {
    content = fs.readFileSync(envPath, 'utf8');
  } catch {
    return; // .env doesn't exist yet
  }

  const line = `SYSTEM_PATH=${dedupedPath}`;
  if (content.includes('SYSTEM_PATH=')) {
    content = content.replace(/^SYSTEM_PATH=.*$/m, line);
  } else {
    content = content.trimEnd() + '\n\n# System PATH captured by zylos init (used by PM2 services)\n' + line + '\n';
  }
  writeEnvFile(envPath, content);
}

// ── Timezone configuration ───────────────────────────────────

// Common timezones grouped for selection
const COMMON_TIMEZONES = [
  { label: 'Asia/Shanghai (UTC+8)', value: 'Asia/Shanghai' },
  { label: 'Asia/Tokyo (UTC+9)', value: 'Asia/Tokyo' },
  { label: 'Asia/Singapore (UTC+8)', value: 'Asia/Singapore' },
  { label: 'Asia/Kolkata (UTC+5:30)', value: 'Asia/Kolkata' },
  { label: 'America/New_York (UTC-5)', value: 'America/New_York' },
  { label: 'America/Chicago (UTC-6)', value: 'America/Chicago' },
  { label: 'America/Los_Angeles (UTC-8)', value: 'America/Los_Angeles' },
  { label: 'Europe/London (UTC+0)', value: 'Europe/London' },
  { label: 'Europe/Berlin (UTC+1)', value: 'Europe/Berlin' },
  { label: 'Australia/Sydney (UTC+11)', value: 'Australia/Sydney' },
  { label: 'Pacific/Auckland (UTC+13)', value: 'Pacific/Auckland' },
  { label: 'UTC', value: 'UTC' },
];

/**
 * Detect the system timezone.
 * @returns {string} IANA timezone name
 */
function detectSystemTimezone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

/**
 * Validate an IANA timezone string.
 * @param {string} tz
 * @returns {boolean}
 */
function isValidTimezone(tz) {
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/**
 * Read the current TZ value from .env.
 * @returns {string|null} TZ value or null if not set
 */
export function readEnvTimezone() {
  const envPath = path.join(ZYLOS_DIR, '.env');
  try {
    const content = fs.readFileSync(envPath, 'utf8');
    return parseDotEnv(content).TZ || null;
  } catch {
    return null;
  }
}

/**
 * Write timezone to .env file. Updates existing TZ= line or adds one.
 * @param {string} tz - IANA timezone name
 */
function writeEnvTimezone(tz) {
  const envPath = path.join(ZYLOS_DIR, '.env');
  let content = '';
  try {
    content = fs.readFileSync(envPath, 'utf8');
  } catch {
    return;
  }

  if (content.match(/^TZ=.*$/m)) {
    content = content.replace(/^TZ=.*$/m, `TZ=${tz}`);
  } else {
    content = content.trimEnd() + `\nTZ=${tz}\n`;
  }
  writeEnvFile(envPath, content);
}

/**
 * Interactive timezone configuration.
 * Auto-detects system timezone and asks user to confirm or select another.
 * On re-init, shows current value and skips prompt.
 *
 * @param {boolean} skipConfirm - Skip interactive prompts (non-interactive mode)
 * @param {boolean} isReinit - Whether this is a re-init of an existing installation
 * @param {string|null} resolvedTz - Timezone from CLI flag or env var (already validated)
 * @param {boolean} quiet - Suppress output (--quiet flag)
 */
export async function configureTimezone(skipConfirm, isReinit, resolvedTz = null, quiet = false, { zoneTabPath } = {}) {
  // CLI flag or env var provided — use directly
  if (resolvedTz) {
    writeEnvTimezone(resolvedTz);
    if (!quiet) console.log(`  ${success(`Timezone: ${bold(resolvedTz)}`)}`);
    return;
  }

  const currentTz = readEnvTimezone();

  // Re-init with valid non-default timezone: just display it
  if (isReinit && currentTz && isValidTimezone(currentTz)) {
    if (!quiet) console.log(`  ${success(`Timezone: ${bold(currentTz)}`)}`);
    return;
  }

  const zoneTable = readZone1970Table(zoneTabPath);
  const detected = detectSystemTimezone();
  const selectable = !zoneTable || isSelectableTimezone(detected, zoneTable);
  if (skipConfirm) {
    const tz = selectable ? detected : 'UTC';
    if (!selectable && !quiet) console.log(`  ${warn(`Detected timezone ${detected} is outside the host's time zone list. Using UTC.`)}`);
    writeEnvTimezone(tz);
    if (!quiet) console.log(`  ${success(`Timezone: ${bold(tz)}`)}`);
    return;
  }

  const useDetected = selectable && await promptYesNo(`  Detected timezone: ${bold(detected)}. Is this correct? [Y/n]: `, true);
  if (useDetected) {
    writeEnvTimezone(detected);
    console.log(`  ${success(`Timezone: ${bold(detected)}`)}`);
    return;
  }

  if (!selectable) console.log(`  ${warn(`Detected timezone ${detected} is outside the host's time zone list.`)}`);
  const common = COMMON_TIMEZONES.filter(({ value }) => !zoneTable || isSelectableTimezone(value, zoneTable));
  const manualChoice = common.length + 1;
  console.log(`\n  ${heading('Select timezone:')}`);
  for (const [index, { label }] of common.entries()) {
    console.log(`    ${index + 1}) ${label}`);
  }
  console.log(`    ${manualChoice}) Other (enter manually)`);

  while (true) {
    const choice = await prompt(`\n  Enter number [1-${manualChoice}]: `);
    const num = parseInt(choice, 10);

    if (num >= 1 && num <= common.length) {
      const tz = common[num - 1].value;
      writeEnvTimezone(tz);
      console.log(`  ${success(`Timezone: ${bold(tz)}`)}`);
      return;
    }

    if (num === manualChoice) {
      while (true) {
        const manual = await prompt('  Enter IANA timezone (e.g., America/Denver): ');
        if (!manual) continue;
        if (isSelectableTimezone(manual, zoneTable)) {
          writeEnvTimezone(manual);
          console.log(`  ${success(`Timezone: ${bold(manual)}`)}`);
          return;
        }
        console.log(`  ${error(`Invalid timezone: "${manual}". Try again.`)}`);
      }
    }

    console.log(`  Please enter a number between 1 and ${manualChoice}.`);
  }
}

/**
 * Ensure ~/zylos/bin is in the user's shell PATH.
 * Detects the user's shell and appends to the appropriate rc file.
 * Idempotent: uses a marker comment to avoid duplicates.
 *
 * @returns {boolean} true if PATH was updated, false if already configured
 */
function ensureBinInPath() {
  // Already in PATH — nothing to do
  if ((process.env.PATH || '').split(':').includes(BIN_DIR)) {
    return false;
  }

  // Update current process PATH immediately so child processes (hooks,
  // services) can find binaries without needing a new shell session
  process.env.PATH = `${BIN_DIR}:${process.env.PATH}`;

  const home = process.env.HOME;
  const marker = '# zylos-managed: bin PATH';
  const snippet = `\n${marker}\nexport PATH="${BIN_DIR}:$PATH"\n`;

  // Write to ~/.profile (sourced by login shells AND non-interactive shells
  // via .profile → .bashrc chain). On Ubuntu, .bashrc has an early-exit guard
  // for non-interactive shells, so appending to .bashrc alone won't work for
  // tools like Claude Code that spawn non-interactive bash processes.
  const profileFile = path.join(home, '.profile');
  let profileUpdated = false;
  try {
    const content = fs.readFileSync(profileFile, 'utf8');
    if (!content.includes(marker)) {
      fs.appendFileSync(profileFile, snippet);
      profileUpdated = true;
    }
  } catch {
    fs.appendFileSync(profileFile, snippet);
    profileUpdated = true;
  }

  // Also write to shell rc file for interactive shells (zsh uses .zshrc,
  // bash interactive shells source .bashrc after the guard)
  const shell = process.env.SHELL || '/bin/bash';
  let rcFile;
  if (shell.endsWith('/zsh')) {
    rcFile = path.join(home, '.zshrc');
  } else if (shell.endsWith('/fish')) {
    return profileUpdated;
  } else {
    rcFile = path.join(home, '.bashrc');
  }

  try {
    const content = fs.readFileSync(rcFile, 'utf8');
    if (content.includes(marker)) return profileUpdated;
  } catch {
    // rc file doesn't exist — we'll create/append
  }

  fs.appendFileSync(rcFile, snippet);
  return true;
}

// ── Installation state detection ────────────────────────────────

/**
 * Detect the current installation state.
 * @returns {'fresh'|'incomplete'|'complete'}
 */
export function detectInstallState() {
  if (!fs.existsSync(ZYLOS_DIR)) return 'fresh';

  const hasSkills = fs.existsSync(SKILLS_DIR);
  const hasComponents = fs.existsSync(COMPONENTS_FILE);
  if (hasSkills && hasComponents) return 'complete';
  if (!hasSkills && !hasComponents
      && !fs.existsSync(path.join(ZYLOS_DIR, 'AGENTS.md'))
      && !fs.existsSync(path.join(ZYLOS_DIR, 'CLAUDE.md'))) {
    return 'fresh';
  }
  return 'incomplete';
}

// ── Session mode selection ──────────────────────────────────────

const INIT_SESSION_MODES = ['single', 'multi'];

/** The open (not complete) mode transition, or null. No C4 database means none can exist. */
async function readOpenModeTransition({ zylosDir = ZYLOS_DIR } = {}) {
  if (!fs.existsSync(path.join(zylosDir, 'comm-bridge', 'c4.db'))) return null;
  const { openReadStore } = await import('../lib/c4-read-store.js');
  const { store, close } = await openReadStore(zylosDir);
  try { return await store.getModeTransition(); } finally { close(); }
}

/**
 * Check `--session-mode` against an installed instance. Only a complete install is
 * checked; fresh and incomplete installs take the flag value.
 * With a session_mode key, the flag must equal it. Without the key, the supervisor's
 * automatic migration moves the instance to multi: `multi` is left to that migration,
 * and `single` is accepted (and later written) only while no mode switch is open.
 * @returns {Promise<{code: string, message: string}|null>} the refusal, or null to continue
 */
export async function initSessionModeConflict(requested, installState,
  { readMode = readSessionMode, readTransition = readOpenModeTransition } = {}) {
  if (!requested || installState !== 'complete') return null;
  let value;
  try { value = readMode(); }
  catch (cause) {
    return { code: 'CONFIG_UNREADABLE',
      message: `Cannot read the current session mode (${cause.message}). zylos init did not change the session mode.` };
  }
  if (value.keyPresent) {
    if (value.mode === requested) return null;
    return { code: 'INIT_SESSION_MODE_MISMATCH',
      message: `This instance is already installed in ${value.mode} session mode; zylos init does not change the mode. ` +
        `To change it, run: zylos session-mode switch ${requested}. zylos init did not change the session mode.` };
  }
  if (requested === 'multi') return null;
  let transition;
  try { transition = await readTransition(); }
  catch (cause) {
    return { code: 'MODE_TRANSITION_UNREADABLE',
      message: `Cannot read whether a session mode switch is in progress (${cause.message}). zylos init did not change the session mode.` };
  }
  if (!transition) return null;
  return { code: 'INIT_SESSION_MODE_SWITCH_IN_PROGRESS',
    message: `A session mode switch (${transition.source_mode} to ${transition.target_mode}) is in progress; zylos init did not change the session mode. ` +
      'Wait until "zylos session-mode status" shows it finished, then run: zylos session-mode switch single.' };
}

/**
 * Config update for session_mode before services start, or null for no write.
 * Fresh and incomplete installs store an explicit `--session-mode`; without it a fresh
 * install defaults to multi only when the key is absent. A complete install writes only
 * `single` into a config without the key, which keeps the automatic migration away.
 */
export function initSessionModeUpdate(installState, requested, { keyPresent = true } = {}) {
  if (installState === 'complete') {
    return requested === 'single' && keyPresent === false ? { set: { session_mode: 'single' } } : null;
  }
  if (requested) return { set: { session_mode: requested } };
  return installState === 'fresh' ? { setIfAbsent: { session_mode: 'multi' } } : null;
}

// ── State reset ─────────────────────────────────────────────────

/**
 * Reset managed state for a fresh install.
 * Removes config, skills, and components while preserving user data
 * (memory/, logs/, .env, CLAUDE.md).
 */
export function resetManagedState() {
  // Stop PM2 services managed by zylos
  let serviceNames = [];
  try {
    serviceNames = getCoreServiceNames();
  } catch {
    console.warn('Warning: Could not read the Core service list; skipping pm2 delete and continuing managed-state cleanup.');
  }
  for (const name of serviceNames) {
    try { execSync(`${shellTool('pm2')} delete "${name}" 2>/dev/null`, { stdio: 'pipe' }); } catch { /* */ }
  }

  // Remove managed directories
  for (const dir of [SKILLS_DIR, CONFIG_DIR, COMPONENTS_DIR, LOCKS_DIR, path.join(ZYLOS_DIR, 'pm2')]) {
    if (fs.lstatSync(dir, { throwIfNoEntry: false })) {
      const root = fs.realpathSync(ZYLOS_DIR);
      removeOwnedTree(root, path.join(root, path.relative(ZYLOS_DIR, dir)));
    }
  }
}

// ── Directory structure ─────────────────────────────────────────

function createDirectoryStructure() {
  fs.mkdirSync(ZYLOS_DIR, { recursive: true, mode: 0o700 });
  for (const { file } of installationModes(ZYLOS_DIR, { fix: true })) {
    console.warn(`Check permissions on ${file}`);
  }
  const dirs = [
    ZYLOS_DIR,
    SKILLS_DIR,
    CONFIG_DIR,
    COMPONENTS_DIR,
    LOCKS_DIR,
    BIN_DIR,
    HTTP_DIR,
    path.join(HTTP_DIR, 'public'),
    path.join(ZYLOS_DIR, 'memory'),
    path.join(ZYLOS_DIR, 'workspace'),
    path.join(ZYLOS_DIR, 'logs'),
    path.join(ZYLOS_DIR, 'pm2'),
  ];

  for (const dir of dirs) {
    fs.mkdirSync(dir, { recursive: true, ...(dir === CONFIG_DIR ? { mode: 0o700 } : {}) });
  }

  if (!fs.existsSync(COMPONENTS_FILE)) {
    fs.writeFileSync(COMPONENTS_FILE, JSON.stringify({}, null, 2));
  }
}

// ── Templates ───────────────────────────────────────────────────

/**
 * Recursively copy source files into dest directory, but only when missing.
 * Preserves user-managed files while ensuring nested template dirs exist.
 */
function copyMissingTree(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyMissingTree(srcPath, destPath);
    } else if (!fs.existsSync(destPath)) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

/**
 * Deploy template files to the zylos directory.
 * - ecosystem.config.cjs: always updated (managed by zylos-core)
 * - .env, CLAUDE.md, memory/*: only created if missing (user-managed)
 */
export async function syncSettingsHooksAfterTemplateDeploy({ zylosDir = ZYLOS_DIR } = {}) {
  return syncRuntimeHooks({ zylosDir });
}

export async function deployTemplates({ freshInstall = false } = {}) {
  if (!fs.existsSync(TEMPLATES_SRC)) return;

  // ecosystem.config.cjs — always update (source of truth for service definitions)
  const pm2Dir = path.join(ZYLOS_DIR, 'pm2');
  fs.mkdirSync(pm2Dir, { recursive: true });
  const ecosystemSrc = path.join(TEMPLATES_SRC, 'pm2', 'ecosystem.config.cjs');
  if (fs.existsSync(ecosystemSrc)) {
    fs.copyFileSync(ecosystemSrc, path.join(pm2Dir, 'ecosystem.config.cjs'));
  }

  // .env — create from template if missing
  const envSrc = path.join(TEMPLATES_SRC, '.env.example');
  const envDest = path.join(ZYLOS_DIR, '.env');
  if (fs.existsSync(envSrc) && !fs.existsSync(envDest)) {
    writeEnvFile(envDest, fs.readFileSync(envSrc, 'utf8'));
    console.log(`  ${success('Created .env from template')}`);
  }

  // Always save current shell PATH to .env (for PM2 services)
  saveSystemPath(envDest);

  const splitResult = freshInstall
    ? activateFreshSplitInstructions({ zylosDir: ZYLOS_DIR, templatesDir: TEMPLATES_SRC })
    : refreshSplitInstructions({ zylosDir: ZYLOS_DIR, templatesDir: TEMPLATES_SRC });
  if (splitResult.pendingMigration) {
    console.log(`  ${warn('PENDING MIGRATION: instruction assets deployed; existing CLAUDE.md/AGENTS.md preserved; run zylos migrate-instructions')}`);
  } else {
    console.log(`  ${success('Split instruction files ready')}`);
  }

  if (freshInstall) {
    fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(CONFIG_DIR, 'onboarding-pending'), '', { flag: 'a', mode: 0o600 });
  }

  // Shared templates fill missing files. Historical state belongs to the user.
  const memorySrc = path.join(TEMPLATES_SRC, 'memory');
  const memoryDest = path.join(ZYLOS_DIR, 'memory');
  if (fs.existsSync(memorySrc)) copyMissingTree(memorySrc, memoryDest);

  // .claude/ project settings (hooks, etc.) — only create missing files
  const claudeSrc = path.join(TEMPLATES_SRC, '.claude');
  const claudeDest = path.join(ZYLOS_DIR, '.claude');
  if (fs.existsSync(claudeSrc)) {
    copyMissingTree(claudeSrc, claudeDest);
  }

  // runtime-env.manifest — create from template if missing
  const manifestSrc = path.join(TEMPLATES_SRC, 'runtime-env.manifest.example');
  if (deployManifestTemplate(manifestSrc, ZYLOS_DIR) === 'created') {
    console.log(`  ${success('Created runtime-env.manifest from template')}`);
  }

  // npm postinstall can only sync assembler hooks for an already-materialized
  // installation. Fresh init creates the assembler above, so converge hooks
  // here after both the instruction assets and settings template exist.
  await syncSettingsHooksAfterTemplateDeploy();
}

// ── Core Skills sync ────────────────────────────────────────────

/**
 * Recursively copy source files into dest directory.
 * Overwrites existing files, adds new files, preserves extra files
 * in dest (e.g., node_modules, data directories not in source).
 */
function copyTree(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyTree(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

/**
 * Sync Core Skills from the zylos package to SKILLS_DIR.
 * Always updates source files from package (core skills are managed
 * by zylos-core, like ecosystem.config.cjs). Preserves node_modules
 * and any extra files not in the package source.
 */
export function syncCoreSkills() {
  if (!fs.existsSync(CORE_SKILLS_SRC)) {
    return { installed: [], updated: [], error: 'Core Skills source not found' };
  }

  const installed = [];
  const updated = [];

  const entries = fs.readdirSync(CORE_SKILLS_SRC, { withFileTypes: true });
  // Publish shared modules before any of their consumers.
  entries.sort((a, b) => Number(b.name === 'comm-bridge') - Number(a.name === 'comm-bridge'));
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;

    const srcDir = path.join(CORE_SKILLS_SRC, entry.name);
    const destDir = path.join(SKILLS_DIR, entry.name);
    const isNew = !fs.existsSync(destDir);

    try {
      copyTree(srcDir, destDir);
      // Manifest from the SOURCE (authoritative package), never a destDir scan:
      // re-running init over an existing skill dir must not absorb local files
      // into the ownership record (issue #715).
      const manifest = generateManifest(srcDir);
      saveMergeBaseline(destDir, srcDir, manifest);
      if (entry.name === 'comm-bridge') writeCorePackageLocation({ skillDir: destDir, packageRoot: PACKAGE_ROOT });
      (isNew ? installed : updated).push(entry.name);
    } catch (err) {
      console.log(`  ${warn(`Failed to sync ${bold(entry.name)}: ${err.message}`)}`);
    }
  }

  return { installed, updated };
}

// ── Skill dependencies ──────────────────────────────────────────

/**
 * Install npm dependencies for all skills that need them.
 */
function installSkillDependencies() {
  const entries = fs.readdirSync(SKILLS_DIR, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const skillDir = path.join(SKILLS_DIR, entry.name);
    const pkgPath = path.join(skillDir, 'package.json');
    if (!fs.existsSync(pkgPath)) continue;

    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      if (!pkg.dependencies || Object.keys(pkg.dependencies).length === 0) continue;

      console.log(`  ${cyan(`Installing ${bold(entry.name)} dependencies...`)}`);
      execSync(`${shellTool('npm')} install --production`, {
        cwd: skillDir,
        stdio: 'inherit',
        timeout: 300000,
      });
    } catch {
      console.log(`  ${warn(`Failed to install ${bold(entry.name)} dependencies`)}`);
    }
  }
}

/**
 * Ensure new-session threshold defaults are explicitly set in config.json.
 * Idempotent — only writes keys that are missing.
 */
async function ensureNewSessionThresholdDefaults() {
  return migrateModelThresholds({ zylosDir: ZYLOS_DIR });
}

export async function seedFreshInstallNewSessionThresholdDefault(options = {}) {
  return (await migrateModelThresholds({ zylosDir: ZYLOS_DIR, ...options })).changed;
}

// ── Database initialization ─────────────────────────────────────

/**
 * Initialize databases for skills that require them.
 */
function initializeDatabases() {
  const dbInitScript = path.join(SKILLS_DIR, 'comm-bridge', 'scripts', 'c4-db.js');
  const dbInitSql = path.join(SKILLS_DIR, 'comm-bridge', 'init-db.sql');
  if (!fs.existsSync(dbInitSql) || !fs.existsSync(dbInitScript)) return;

  try {
    execSync(`node "${dbInitScript}" init`, {
      cwd: path.join(SKILLS_DIR, 'comm-bridge'),
      stdio: 'pipe',
      timeout: 10000,
    });
    console.log(`  ${success('Database initialized')}`);
  } catch (err) {
    const msg = err.stderr?.toString().trim() || err.stdout?.toString().trim() || err.message;
    console.log(`  ${warn(`Database init failed: ${msg}`)}`);
  }
}

// ── Service startup ─────────────────────────────────────────────

export async function startServicesWithDashboard(opts, startServices = startCoreServices, deps = {}) {
  const dashboardAccess = { zylosDir: ZYLOS_DIR, noCaddy: opts.caddy === false, quiet: opts.quiet };
  const servicesStarted = await startServices(dashboardAccess);
  let dashboardUrl;
  try { dashboardUrl = dashboardAccessAddress(dashboardAccess).url; } catch { /* Cleanup still runs if Dashboard configuration needs repair. */ }
  const removal = await (deps.finalizeWebConsoleRemoval || finalizeWebConsoleRemoval)({
    zylosDir:ZYLOS_DIR, noCaddy:opts.caddy === false,
    dashboardUrl,
  });
  for (const message of removal.warnings) (deps.log || console.log)(`  ${warn(message)}`);
  try {
    if (removal.pm2Changed && (deps.savePm2ProcessList || savePm2ProcessList)() === false) {
      (deps.log || console.log)(`  ${warn('The PM2 startup list still needs saving after recovery cleanup: run pm2 save when recovery is complete.')}`);
    }
  } catch {
    (deps.log || console.log)(`  ${warn('Could not save the PM2 startup list; run pm2 save after cleanup.')}`);
  }
  return { dashboardAccess, servicesStarted };
}

/**
 * Makes sure pm2-logrotate rotates PM2 logs. An existing module keeps its
 * settings; a failed install only warns and never changes the init result.
 */
export async function ensureInitLogRotation({ quiet = false } = {}, deps = {}) {
  let result;
  try { result = await (deps.ensure || ensurePm2LogRotate)(); }
  catch (failure) { result = { state: 'failed', warning: logRotateFailureWarning(failure.message) }; }
  const log = deps.log || console.log;
  if (result.state === 'installed') {
    if (!quiet) log(`  ${success(`PM2 log rotation installed (pm2-logrotate: ${describeLogRotateDefaults()})`)}`);
  } else if (result.state === 'present') {
    if (!quiet) log(`  ${success('PM2 log rotation present (pm2-logrotate settings kept)')}`);
  } else {
    (deps.warn || console.warn)(`  ${warn(result.warning)}`);
  }
  return result;
}

/**
 * Prepare and start core services via PM2 ecosystem config.
 * @returns {Promise<number>} Number of services successfully started
 */
export async function startCoreServices(dashboardAccess = null) {
  installSkillDependencies();
  try {
    const generated = await provisionDashboardAuth(ZYLOS_DIR);
    if (dashboardAccess) Object.assign(dashboardAccess, generated);
    execFileSync(process.execPath, [path.join(SKILLS_DIR, 'dashboard', 'hooks', 'post-install.js')], {
      stdio: 'pipe', env: { ...process.env, ZYLOS_DIR }, timeout: 30_000,
    });
  } catch (err) {
    if (dashboardAccess && dashboardAccess.password === undefined) dashboardAccess.provisionFailed = true;
    console.log(`  ${warn(`Dashboard configuration failed: ${err.message}`)}`);
  }
  initializeDatabases();
  // PM2 starts Caddy below, after the validated route has been written.
  const dashboardRoute = dashboardAccess?.noCaddy ? { state: 'skipped' } : applyDashboardRoute({ zylosDir: ZYLOS_DIR, reload: false });
  if (dashboardAccess) dashboardAccess.routed = dashboardRoute.state === 'done';
  if (dashboardRoute.state === 'failed') {
    const reason = dashboardRoute.error?.message || 'route setup failed';
    if (dashboardAccess) dashboardAccess.routeFailed = reason;
    console.log(`  ${warn('Dashboard route requires attention: ' + reason)}`);
  }

  const ecosystemPath = path.join(ZYLOS_DIR, 'pm2', 'ecosystem.config.cjs');
  if (!fs.existsSync(ecosystemPath)) {
    console.log(`  ${warn('ecosystem.config.cjs not found')}`);
    return 0;
  }

  try {
    // Delete existing core services first so PM2 fully re-evaluates ecosystem config
    // (--update-env does NOT re-execute the JS, so env changes like SYSTEM_PATH won't apply)
    const serviceNames = getCoreServiceNames();
    for (const name of serviceNames) {
      try { execSync(`${shellTool('pm2')} delete "${name}"`, { stdio: 'pipe' }); } catch {}
    }
    execSync(`${shellTool('pm2')} start "${ecosystemPath}"`, { stdio: 'pipe', timeout: 30000, env: systemSendEnvironment() });
    savePm2ProcessList({save: () => execSync(`${shellTool('pm2')} save`, { stdio: 'pipe' })});
  } catch (err) {
    console.log(`  ${warn(`Failed to start services: ${err.message}`)}`);
    return 0;
  }

  // Report status of core services only
  try {
    const serviceNames = getCoreServiceNames();
    const list = execSync(`${shellTool('pm2')} jlist`, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
    const procs = JSON.parse(list);
    let started = 0;
    for (const proc of procs) {
      if (!serviceNames.includes(proc.name)) continue;
      if (proc.pm2_env?.status === 'online') {
        console.log(`  ${success(bold(proc.name))}`);
        started++;
      } else {
        console.log(`  ${error(`${bold(proc.name)}: ${proc.pm2_env?.status || 'unknown'}`)}`);
      }
    }
    return started;
  } catch {
    return 0;
  }
}

// ── PM2 boot auto-start ──────────────────────────────────────────

/**
 * Find the absolute path of the pm2 binary.
 */
function findPm2Binary() {
  return toolPath('pm2');
}

/**
 * Build a systemd unit that starts PM2 in foreground mode (Type=simple).
 * This is more reliable than the unit generated by `pm2 startup`, which uses
 * PIDFile-based tracking and can fail on reboot when stale pid files exist.
 */
function buildPm2SystemdUnit(user, home, pm2Path) {
  const pm2Home = path.join(home, '.pm2');
  const currentPath = process.env.PATH || '/usr/local/bin:/usr/bin:/bin';
  return `[Unit]
Description=PM2 process manager for ${user}
Documentation=https://pm2.keymetrics.io/
After=network.target

[Service]
Type=simple
User=${user}
Environment=PATH=${currentPath}
Environment=PM2_HOME=${pm2Home}
Environment=HOME=${home}
ExecStart=${pm2Path} resurrect --no-daemon
ExecReload=${pm2Path} reload all
ExecStop=${pm2Path} kill
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
`;
}

/**
 * Fallback: use `pm2 startup` for platforms without systemd (macOS, etc.).
 * On macOS this generates a launchd plist which is reliable.
 */
function setupPm2StartupViaCommand() {
  const result = spawnSync(toolPath('pm2'), ['startup'], {
    encoding: 'utf8',
    stdio: 'pipe',
    timeout: 15000,
  });

  const output = [result.stdout, result.stderr].filter(Boolean).join('\n');

  const sudoMatch = output.match(/^(sudo .+)$/m);
  if (sudoMatch) {
    const sudoResult = spawnSync('sh', ['-c', sudoMatch[1]], {
      stdio: 'inherit',
      timeout: 60000,
    });
    if (sudoResult.status === 0) {
      console.log(`  ${success('PM2 boot auto-start configured')}`);
    } else {
      console.log(`  ${warn('PM2 boot auto-start: sudo did not complete.')}`);
      console.log(`    This is optional — Zylos works fine without it.`);
      console.log(`    ${cyan('To enable later, run:')} ${bold(sudoMatch[1])}`);
    }
    return;
  }

  if (result.status === 0) {
    console.log(`  ${success('PM2 boot auto-start configured')}`);
  } else {
    const msg = output.trim().split('\n')[0] || 'unknown error';
    console.log(`  ${warn(`PM2 boot auto-start setup failed: ${msg}`)}`);
    console.log(`    ${dim('Fix manually: pm2 startup (then run the sudo command it outputs)')}`);
  }
}

/**
 * Configure PM2 to auto-start on system boot.
 * - Linux with systemd: generates a stable unit directly (avoids PIDFile issues)
 * - Other platforms (macOS, etc.): falls back to `pm2 startup`
 */
function setupPm2Startup() {
  if (process.platform !== 'linux' || !commandExists('systemctl')) {
    setupPm2StartupViaCommand();
    return;
  }

  const user = os.userInfo().username;
  const home = os.homedir();
  const unitName = `pm2-${user}.service`;
  const unitPath = `/etc/systemd/system/${unitName}`;
  const tempUnitPath = path.join(ZYLOS_DIR, `${unitName}.tmp`);

  try {
    const pm2Path = findPm2Binary();
    const unitContent = buildPm2SystemdUnit(user, home, pm2Path);
    fs.writeFileSync(tempUnitPath, unitContent, 'utf8');

    for (const args of [
      ['install', '-m', '0644', tempUnitPath, unitPath],
      ['systemctl', 'daemon-reload'],
      ['systemctl', 'enable', unitName],
    ]) {
      const result = spawnSync('sudo', args, {
        stdio: 'inherit',
        timeout: 60000,
      });
      if (result.status !== 0) {
        console.log(`  ${warn('PM2 boot auto-start: sudo did not complete.')}`);
        console.log(`    This is optional — Zylos works fine without it.`);
        console.log(`    ${cyan('To enable later, run:')} ${bold('zylos init')}`);
        return;
      }
    }

    console.log(`  ${success(`PM2 boot auto-start configured (${unitName})`)}`);
    console.log(`    ${dim(`Unit: ${unitPath}`)}`);
    warnIfForeignCgroup();
  } catch (err) {
    console.log(`  ${warn(`PM2 boot auto-start setup failed: ${err.message}`)}`);
    console.log(`    ${dim('Fix manually: pm2 startup (then run the sudo command it outputs)')}`);
  } finally {
    try { fs.unlinkSync(tempUnitPath); } catch { /* ignore */ }
  }
}

/**
 * Warn if the PM2 daemon is running inside another service's cgroup.
 * This happens when zylos init is called from a systemd service — PM2
 * inherits the caller's cgroup instead of running under pm2-<user>.service.
 */
function warnIfForeignCgroup() {
  if (process.platform !== 'linux') return;

  try {
    const pidFile = path.join(os.homedir(), '.pm2', 'pm2.pid');
    if (!fs.existsSync(pidFile)) return;
    const pm2Pid = fs.readFileSync(pidFile, 'utf8').trim();
    if (!pm2Pid) return;

    const cgroupPath = `/proc/${pm2Pid}/cgroup`;
    if (!fs.existsSync(cgroupPath)) return;
    const cgroup = fs.readFileSync(cgroupPath, 'utf8').trim();

    const user = os.userInfo().username;
    const expectedUnit = `pm2-${user}.service`;

    // If PM2 is in its own systemd unit or in user scope, it's fine
    if (cgroup.includes(expectedUnit)) return;

    // If running in a Docker container (no systemd), skip
    if (fs.existsSync('/.dockerenv')) return;

    // PM2 daemon is in a foreign cgroup — warn
    // Extract the service name from the cgroup path for a clear message
    // cgroup v2: single line "0::/system.slice/foo.service"
    // cgroup v1: multiple lines "12:pids:/system.slice/foo.service\n..."
    const serviceMatch = cgroup.match(/\/([^/\n]+\.service)/);
    const foreignService = serviceMatch ? serviceMatch[1] : null;

    if (foreignService) {
      console.log(`  ${warn(`PM2 daemon is running inside ${bold(foreignService)}'s cgroup.`)}`);
    } else {
      console.log(`  ${warn('PM2 daemon is not running under its own systemd unit.')}`);
    }
    console.log(`    If ${foreignService || 'that service'} is restarted, PM2 will be killed.`);
    console.log(`    ${cyan('Reboot to let PM2 start under')} ${bold(expectedUnit)}.`);
  } catch {
    // Best-effort check — don't fail init if we can't read cgroup info
  }
}

// ── Caddy web server setup ───────────────────────────────────────

/**
 * Detect system architecture for Caddy binary download.
 * @returns {{ os: string, arch: string }}
 */
function detectPlatform() {
  const platform = process.platform === 'darwin' ? 'mac' : 'linux';
  const archMap = { x64: 'amd64', arm64: 'arm64', arm: 'armv7' };
  const arch = archMap[process.arch] || 'amd64';
  return { os: platform, arch };
}

/**
 * Get the latest Caddy version from GitHub API.
 * Falls back to a known stable version on failure.
 * @returns {string} Version string without 'v' prefix (e.g. "2.10.2")
 */
export function getLatestCaddyVersion() {
  const FALLBACK_VERSION = '2.10.2';
  try {
    const output = githubRequestSync(githubUrl('releaseLatest', 'caddyserver/caddy'), { timeout: 15000 });
    const data = JSON.parse(output);
    return (data.tag_name || '').replace(/^v/, '') || FALLBACK_VERSION;
  } catch {
    return FALLBACK_VERSION;
  }
}

/**
 * Download Caddy binary to ~/zylos/bin/caddy.
 * @returns {boolean} true if download succeeded
 */
export function downloadCaddy() {
  if (fs.existsSync(CADDY_BIN)) {
    console.log(`  ${success('Caddy binary already installed')}`);
    return true;
  }

  const { os: platform, arch } = detectPlatform();
  console.log(`  ${dim(`Detecting platform: ${platform}/${arch}`)}`);

  const version = getLatestCaddyVersion();
  console.log(`  ${dim(`Latest Caddy version: v${version}`)}`);

  const filename = `caddy_${version}_${platform}_${arch}.tar.gz`;
  const url = githubUrl('releaseAsset', 'caddyserver/caddy', { ref: `v${version}`, asset: filename });
  const tmpDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'zylos-caddy-'));
  const tarballPath = path.join(tmpDir, filename);

  try {
    console.log(`  ${cyan('Downloading Caddy...')}`);
    githubRequestSync(url, { output: tarballPath });

    // Extract just the caddy binary
    execFileSync('tar', ['xzf', tarballPath, '-C', tmpDir, 'caddy'], {
      stdio: 'pipe',
      timeout: 30000,
    });

    // Move to bin directory
    fs.mkdirSync(BIN_DIR, { recursive: true });
    fs.copyFileSync(path.join(tmpDir, 'caddy'), CADDY_BIN);
    fs.chmodSync(CADDY_BIN, 0o755);

    console.log(`  ${success(`Caddy v${version} installed to ~/zylos/bin/caddy`)}`);
    return true;
  } catch (err) {
    console.log(`  ${warn(`Failed to download Caddy: ${err.message}`)}`);
    return false;
  } finally {
    removeOwnedTree(path.dirname(tmpDir), tmpDir);
  }
}

/**
 * Set CAP_NET_BIND_SERVICE on Caddy binary so it can bind to ports 80/443
 * without running as root. Requires one-time sudo.
 * @returns {boolean} true if setcap succeeded
 */
function setCaddyCapabilities() {
  if (process.platform === 'darwin') return true; // macOS doesn't need this
  if (process.getuid?.() === 0) return true; // root already has all capabilities

  try {
    // Check if capability is already set
    const caps = execSync(`getcap "${CADDY_BIN}" 2>/dev/null`, {
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    if (caps.includes('cap_net_bind_service')) {
      return true;
    }
  } catch { /* continue */ }

  try {
    execSync(`sudo setcap cap_net_bind_service=+ep "${CADDY_BIN}"`, {
      stdio: 'pipe',
      timeout: 10000,
    });
    console.log(`  ${success('Port binding capability set (ports 80/443)')}`);
    return true;
  } catch {
    console.log(`  ${warn('Could not set port binding capability (sudo required)')}`);
    console.log(`    ${dim('Caddy may not be able to bind to ports 80/443.')}`);
    console.log(`    ${dim(`Fix manually: sudo setcap cap_net_bind_service=+ep "${CADDY_BIN}"`)}`);
    return false;
  }
}

/**
 * Default HTTP port for local address mode (high port, no setcap needed).
 */
const LOCAL_HTTP_PORT = 3800;

/**
 * Check if a domain/address is a local or private address.
 * @param {string} addr - Domain or IP address
 * @returns {boolean}
 */
export function isLocalAddress(addr) {
  const a = addr.trim().toLowerCase();
  if (a === 'localhost' || a === 'localhost.') return true;
  // 0.0.0.0 (bind-all, not routable)
  if (a === '0.0.0.0') return true;
  // 127.x.x.x loopback
  if (/^127\./.test(a)) return true;
  // Private IPv4 ranges
  if (/^10\./.test(a)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(a)) return true;
  if (/^192\.168\./.test(a)) return true;
  // IPv6 loopback
  if (a === '::1') return true;
  // IPv4-mapped IPv6 loopback
  if (a === '::ffff:127.0.0.1') return true;
  // IPv6 link-local (fe80::) and unique local (fc00::/7 → fc00:: and fd00::)
  if (/^fe80:/i.test(a) || /^f[cd][0-9a-f]{2}:/i.test(a)) return true;
  return false;
}

/**
 * Generate a Caddyfile for the given domain and protocol.
 * @param {string} domain - The domain name
 * @param {string} [protocol='https'] - 'https' (bare domain, auto-cert) or 'http'
 * @param {number} [port] - Optional port override (used for local addresses)
 */
export function generateCaddyfile(domain, protocol = 'https', port) {
  const publicDir = path.join(HTTP_DIR, 'public');
  fs.mkdirSync(publicDir, { recursive: true });

  // Caddy syntax: bare domain = HTTPS + auto-cert, http:// prefix = HTTP only
  // For local addresses, bind to a specific port to avoid occupying 80/443
  let siteAddress;
  if (port != null) {
    siteAddress = `http://${domain}:${port}`;
  } else {
    siteAddress = protocol === 'http' ? `http://${domain}` : domain;
  }

  const content = `# Zylos Caddyfile — managed by zylos-core
# Domain: ${domain}
# Protocol: ${protocol}

${siteAddress} {
    header >X-Robots-Tag "noindex, nofollow"

    root * ${publicDir}

    file_server {
        hide .git .env *.db *.json
    }

    @markdown path *.md
    handle @markdown {
        header Content-Type "text/plain; charset=utf-8"
    }

    handle /health {
        respond "OK" 200
    }

    log {
        output file ${HTTP_DIR}/caddy-access.log {
            roll_size 10mb
            roll_keep 3
        }
    }
}
`;

  fs.writeFileSync(CADDYFILE, content);
}

/**
 * Run the Caddy setup flow: download binary, prompt for domain,
 * generate Caddyfile, set capabilities.
 * @param {boolean} skipConfirm - Skip interactive prompts
 * @param {object} opts - Resolved CLI options
 * @returns {Promise<boolean>} true if Caddy was set up
 */
async function setupCaddy(skipConfirm, opts = {}) {
  const quiet = opts.quiet;

  // --no-caddy: skip entirely
  if (opts.caddy === false) {
    if (!quiet) console.log(`  ${dim('Caddy setup skipped (--no-caddy).')}`);
    return true; // not a failure, just skipped
  }

  // Check if already fully set up (and no override flags)
  if (fs.existsSync(CADDY_BIN) && fs.existsSync(CADDYFILE) && !opts.domain) {
    const config = getZylosConfig();
    if (config.domain) {
      const proto = config.protocol || 'https';
      if (!quiet) console.log(`  ${success(`Caddy already configured (${bold(`${proto}://${config.domain}`)})`)}`);
      return true;
    }
  }

  // Ask user if they want Caddy (skip prompt if --caddy, domain, or -y)
  if (!skipConfirm && opts.caddy !== true && !opts.domain) {
    const wantCaddy = await promptYesNo('Set up Caddy web server? [Y/n]: ', true);
    if (!wantCaddy) {
      if (!quiet) console.log(`  ${dim('Skipping Caddy setup. Run "zylos init" later to set up.')}`);
      return false;
    }
  }

  // Resolve domain: CLI/env > existing config > interactive prompt
  const config = getZylosConfig();
  let domain = opts.domain || config.domain || '';
  if (!domain || domain === 'your.domain.com') {
    if (!skipConfirm) {
      domain = await prompt(
        'Enter your domain for HTTPS access (e.g., zylos.example.com),\n'
        + '  or leave empty for local-only access: '
      );
    }
    if (!domain) {
      if (opts.caddy === true) {
        // --caddy without domain: install binary but skip Caddyfile
        if (!quiet) console.log(`  ${dim('No domain provided. Installing Caddy binary only.')}`);
        if (!downloadCaddy()) return false;
        setCaddyCapabilities();
        return true;
      }
      if (!quiet) console.log(`  ${warn('No domain provided. Skipping Caddy setup.')}`);
      return false;
    }
  }

  // Detect local addresses: localhost, 127.x.x.x, private IPs
  const isLocal = isLocalAddress(domain);

  // Resolve protocol: CLI/env > existing config > prompt > default
  let protocol;
  let localPort;
  if (isLocal) {
    // Local addresses: force HTTP on a high port, skip HTTPS prompt
    protocol = 'http';
    localPort = LOCAL_HTTP_PORT;
    if (!quiet) console.log(`  ${dim(`Local address detected — using HTTP on port ${LOCAL_HTTP_PORT} (no HTTPS certificate needed).`)}`);
  } else {
    if (opts.https === true) protocol = 'https';
    else if (opts.https === false) protocol = 'http';
    else protocol = config.protocol || '';

    if (!protocol && !skipConfirm) {
      const useHttps = await promptYesNo('Use HTTPS with auto-certificate? [Y/n]: ', true);
      protocol = useHttps ? 'https' : 'http';
    }
    if (!protocol) protocol = 'https';
  }

  // Save domain and protocol to config.json
  updateZylosConfigLocked({ set: { domain, protocol, ...(localPort != null ? { port: localPort } : {}) } });
  if (!quiet) {
    if (localPort) {
      console.log(`  ${dim('Address:')} ${bold(`http://${domain}:${localPort}`)}`);
    } else {
      console.log(`  ${dim('Domain:')} ${bold(domain)}`);
      console.log(`  ${dim('Protocol:')} ${bold(protocol)}`);
    }
  }

  // Download Caddy binary
  if (!downloadCaddy()) return false;

  // Set capabilities for port binding (only needed for ports < 1024)
  if (!localPort) {
    setCaddyCapabilities();
  }

  // Generate Caddyfile
  fs.mkdirSync(HTTP_DIR, { recursive: true });
  generateCaddyfile(domain, protocol, localPort);
  if (!quiet) console.log(`  ${success('Caddyfile generated at ~/zylos/http/Caddyfile')}`);

  return true;
}

// ── CLI flag parsing & validation ────────────────────────────────

/**
 * Parse CLI flags for `zylos init`.
 * Supports long flags, short flags, and combined short flags (e.g., -yq).
 *
 * @param {string[]} args - CLI arguments (after command name)
 * @returns {object} Parsed options
 */
export function parseInitFlags(args) {
  const opts = {
    yes: false,
    quiet: false,
    help: false,
    skipConsent: false,
    timezone: null,
    runtime: null,  // a registered runtime id — set via --runtime flag
    setupToken: null,
    apiKey: null,
    authToken: null,
    authFromEnv: false,
    codexApiKey: null,
    baseUrl: null,
    codexBaseUrl: null,
    domain: null,
    https: null,   // null = not specified, true = --https, false = --no-https
    caddy: null,   // null = not specified, true = --caddy, false = --no-caddy
    sessionMode: null, // 'single' | 'multi' — set via --session-mode
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];

    // Combined short flags (e.g., -yq → -y + -q)
    if (arg.startsWith('-') && !arg.startsWith('--') && arg.length > 2) {
      for (const ch of arg.slice(1)) {
        if (ch === 'y') opts.yes = true;
        else if (ch === 'q') opts.quiet = true;
        else if (ch === 'h') opts.help = true;
        else throw new Error(`Unknown init option: -${ch}`);
      }
      continue;
    }

    switch (arg) {
      case '--yes': case '-y': opts.yes = true; break;
      case '--quiet': case '-q': opts.quiet = true; break;
      case '--help': case '-h': opts.help = true; break;
      case '--timezone':
      case '--runtime':
      case '--setup-token':
      case '--api-key':
      case '--auth-token':
      case '--codex-api-key':
      case '--base-url':
      case '--codex-base-url':
      case '--domain':
      case '--session-mode': {
        const val = args[++i];
        if (!val || val.startsWith('-')) {
          console.error(`${error(`Error: ${arg} requires a value`)}`);
          process.exit(1);
        }
        if (arg === '--session-mode' && !INIT_SESSION_MODES.includes(val)) {
          console.error(`${error(`Error [INIT_SESSION_MODE_INVALID]: --session-mode must be single or multi (got "${val}")`)}`);
          process.exit(1);
        }
        if (arg === '--timezone') opts.timezone = val;
        else if (arg === '--runtime') opts.runtime = val;
        else if (arg === '--setup-token') opts.setupToken = val;
        else if (arg === '--api-key') opts.apiKey = val;
        else if (arg === '--auth-token') opts.authToken = val;
        else if (arg === '--codex-api-key') opts.codexApiKey = val;
        else if (arg === '--base-url') opts.baseUrl = val;
        else if (arg === '--codex-base-url') opts.codexBaseUrl = val;
        else if (arg === '--domain') opts.domain = val;
        else if (arg === '--session-mode') opts.sessionMode = val;
        break;
      }
      case '--https': opts.https = true; break;
      case '--no-https': opts.https = false; break;
      case '--caddy': opts.caddy = true; break;
      case '--no-caddy': opts.caddy = false; break;
      case '--skip-consent': opts.skipConsent = true; break;
      case '--json': break; // init intentionally retains its multi-step text output.
      default: throw new Error(`Unknown init option: ${arg}`);
    }
  }

  return opts;
}

export async function resolveFromEnv(opts, { root = ZYLOS_DIR, log = console.log, findRuntime = getRuntime, savedDefaults = {} } = {}) {
  for (const id of SUPPORTED_RUNTIMES) {
    const { auth } = await findRuntime(id);
    if (auth.initOptionsFromEnv !== UNSUPPORTED) auth.initOptionsFromEnv(opts, { root, log, savedDefault: savedDefaults[id] === true, hasSavedDefault: savedDefaults[id] === true });
  }
  if (opts.runtime === null && process.env.ZYLOS_RUNTIME) {
    opts.runtime = process.env.ZYLOS_RUNTIME;
  }
  if (opts.domain === null && process.env.ZYLOS_DOMAIN) {
    opts.domain = process.env.ZYLOS_DOMAIN;
  }
  if (opts.https === null && process.env.ZYLOS_PROTOCOL) {
    opts.https = process.env.ZYLOS_PROTOCOL === 'https';
  }
  // TZ: do NOT pick up ambient TZ from the environment.
  // Docker containers often have TZ=UTC set by default, which would silently
  // overwrite user-configured timezones on re-init. Only --timezone flag applies.
  // The auto-detect in configureTimezone() will handle the default case.
}

function isSelectableTimezone(tz, zoneTable) {
  return isValidTimezone(tz) && (!zoneTable || zoneTable.has(tz));
}

export function validateInitOptions(opts, { deferApiFormat = false, zoneTabPath } = {}) {
  if ([opts.setupToken, opts.apiKey, opts.authToken].filter(Boolean).length > 1) {
    return '--setup-token, --api-key and --auth-token are mutually exclusive.\n  Choose one Claude credential.';
  }
  if ([opts.setupToken, opts.apiKey, opts.authToken, opts.codexApiKey].some(value => value && !isPrintableAsciiCredential(value))) {
    return 'Invalid credential format: only printable ASCII characters are allowed.';
  }

  // Setup token format
  if (opts.setupToken && !opts.setupToken.startsWith('sk-ant-oat')) {
    return 'Invalid setup token. It should start with "sk-ant-oat".\n  Generate one with: claude setup-token\n  Then run: zylos init --setup-token <token>';
  }

  // API key format (reject setup tokens — they start with sk-ant-oat)
  if (!deferApiFormat && opts.apiKey && isOfficialClaudeBaseUrl(opts.baseUrl) && !opts.apiKey.startsWith('sk-ant-')) {
    return 'Invalid API key. It should start with "sk-ant-".\n  Get your key at: https://console.anthropic.com/settings/keys\n  Then run: zylos init --api-key <key>';
  }
  if (!deferApiFormat && opts.apiKey && isOfficialClaudeBaseUrl(opts.baseUrl) && opts.apiKey.startsWith('sk-ant-oat')) {
    return 'That looks like a setup token, not an API key.\n  Use --setup-token instead: zylos init --setup-token <token>';
  }

  // Runtime validation
  if (opts.runtime && !SUPPORTED_RUNTIMES.includes(opts.runtime)) {
    return `Invalid runtime: "${opts.runtime}".\n  Supported: ${SUPPORTED_RUNTIMES.join(', ')}\n  Example: zylos init --runtime codex`;
  }

  // Timezone validation
  if (opts.timezone) {
    const zoneTable = readZone1970Table(zoneTabPath);
    if (!isSelectableTimezone(opts.timezone, zoneTable)) {
      return `Invalid timezone: "${opts.timezone}".\n  Run: zylos init --timezone Asia/Shanghai`;
    }
  }

  if (opts.baseUrl && !isValidBaseUrl(opts.baseUrl)) {
    return 'Invalid base URL. Use an HTTP(S) URL without credentials, query or fragment.\n  Run: zylos init --base-url https://example.com';
  }
  if (opts.codexBaseUrl && !isValidBaseUrl(opts.codexBaseUrl)) {
    return 'Invalid Codex base URL. Use an HTTP(S) URL without credentials, query or fragment.\n  Run: zylos init --codex-base-url https://example.com/v1';
  }

  // Domain validation (basic hostname check)
  if (opts.domain) {
    if (!DOMAIN_PATTERN.test(opts.domain)) {
      return `Invalid domain: "${opts.domain}".\n  Run: zylos init --domain agent.example.com`;
    }
  }

  // Protocol validation (via ZYLOS_PROTOCOL env var — already resolved to boolean,
  // but validate the raw env var if it was the source)
  if (process.env.ZYLOS_PROTOCOL && !['https', 'http'].includes(process.env.ZYLOS_PROTOCOL)) {
    return `Invalid ZYLOS_PROTOCOL: "${process.env.ZYLOS_PROTOCOL}". Must be "https" or "http".`;
  }

  return null;
}

/** Validate known inputs before preparation; saved API endpoints are resolved later. */
export function validateInitInput(opts) {
  return validateInitOptions(opts, { deferApiFormat: opts.baseUrl === null });
}

/** Ask for the relay's documented header rather than probing different credential kinds. */
/** Persist post-template auth values; a partial write must stop init before services start. */
export async function persistInitCredentials(pending, { log = console.log, reportError = console.error, findRuntime = getRuntime, deps, root = ZYLOS_DIR } = {}) {
  try {
    for (const id of SUPPORTED_RUNTIMES) {
      if (!Object.values(pending[id] ?? {}).some(Boolean)) continue;
      const values = pending[id] ?? {};
      const credential = values.credential ?? (values.setupToken ? { kind: 'setup-token', secret: values.setupToken, baseUrl: values.baseUrl }
        : values.authToken ? { kind: 'auth-token', secret: values.authToken, baseUrl: values.baseUrl }
          : values.apiKey ? { kind: 'api-key', secret: values.apiKey, baseUrl: values.baseUrl }
            : values.codexApiKey ? { kind: 'api-key', secret: values.codexApiKey, baseUrl: values.baseUrl } : null);
      if (credential) {
        const result = await saveDefaultSecret({ runtime: id, ...credential, confirmed: true }, { root, runtimeFor: findRuntime });
        if (!result.ok) throw new Error(result.error?.message || 'credential persistence failed');
        for (const key of id === 'claude' ? ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN']
          : id === 'codex' ? ['OPENAI_API_KEY', 'CODEX_API_KEY'] : ['GEMINI_API_KEY']) delete process.env[key];
        continue;
      }
      const { auth } = await findRuntime(id);
      if (auth.initPersist !== UNSUPPORTED && !auth.initPersist(pending[id], { log, deps })) {
        throw new Error('credential persistence failed');
      }
    }
    return true;
  } catch {
    reportError(`  ${error('Failed to persist runtime credentials or API endpoint. Initialization stopped before starting services; repair credential storage and retry.')}`);
    return false;
  }
}

export async function continueInitAfterPersistence(values, continuation, {
  persist = persistInitCredentials, onFailure = () => { process.exitCode = 1; },
} = {}) {
  if (!await persist(values)) { onFailure(); return false; }
  await continuation();
  return true;
}

/** Consume authentication failure and preserve earlier preparation failures. */
export function consumeInitAuthenticationResult(authentication, exitCode = 0) {
  if (authentication.failed) {
    process.exitCode = 1;
    return { shouldStop: true, exitCode: 1 };
  }
  return { shouldStop: false, exitCode: Math.max(exitCode, authentication.exitCode) };
}

/** The selected runtime's real authentication step, before post-template persistence. */
export async function runInitAuthentication(opts, {
  runtime: selectedId, skipConfirm = false, quiet = false, choose = promptChoice, secret = promptSecret,
  validate = validateInitOptions, nativeLogin = runInitNativeLogin, log = console.log, reportError = console.error,
  findRuntime = getRuntime, deps, savedDefault = false, resolveAddress = async (_kind, explicit) => explicit,
} = {}) {
  const rt = await findRuntime(selectedId);
  let result;
  if (rt.auth.initAuthenticate === UNSUPPORTED) {
    let authenticated = false;
    try {
      authenticated = rt.identity.findExecutable() !== null && (await rt.auth.checkAuth()).status === 'success';
    } catch { /* treat an unavailable check as uncertain */ }
    if (!authenticated) reportError(rt.auth.remedy);
    result = { authenticated, exitCode: authenticated ? 0 : 1, apiAttempted: false, pending: {}, unauthenticatedBox: [rt.auth.remedy] };
  } else {
    result = await rt.auth.initAuthenticate(opts, { skipConfirm, quiet, choose, secret, validate, nativeLogin, log, reportError, deps, savedDefault, resolveAddress });
  }
  if (result.failed) return { authenticated: false, failed: true, exitCode: 1, pending: {} };

  const pending = { [selectedId]: result.pending };
  if (rt.auth.initApplyBaseUrl !== UNSUPPORTED) {
    for (const id of SUPPORTED_RUNTIMES) {
      const { auth } = await findRuntime(id);
      if (auth.initApplyBaseUrl === UNSUPPORTED) continue;
      const selected = id === selectedId;
      const baseUrl = auth.initApplyBaseUrl(opts, { selected, apiAttempted: selected && result.apiAttempted, deps });
      if (baseUrl) pending[id] = { ...pending[id], baseUrl };
    }
  }
  return { authenticated: result.authenticated, exitCode: result.exitCode, pending, unauthenticatedBox: result.unauthenticatedBox };
}

/**
 * Print help text for `zylos init`.
 */
export function printInitHelp() {
  console.log(`
Usage: zylos init [options]

Options:
  --upstream-config <source>  Local file, HTTPS profile URL, or direct (this run only)
  Source priority: CLI > environment > saved > direct.
  Claude credential exception: environment variables do not override credentials already in .env.
  Save a default explicitly: zylos upstream set <source>; remove it: zylos upstream clear.
  -y, --yes                  Force non-interactive mode (even with a TTY)
  -q, --quiet                Minimal output
  --runtime <name>           Agent runtime: claude (default), codex, or agy
  --timezone <tz>            Set timezone (IANA format, e.g., Asia/Shanghai)
  --setup-token <token>      Authenticate with Claude setup token
  --api-key <key>            Claude credential sent as x-api-key
  --auth-token <token>       Claude credential sent as Authorization: Bearer
  --codex-api-key <key>      Codex credential sent as Authorization: Bearer
  --base-url <url>           Claude API root/prefix (appends /v1/models for verification)
  --codex-base-url <url>     Codex API base, usually ending /v1 (verifies /models)
  --domain <domain>          Configure Caddy with this domain
  --https / --no-https       Enable/disable HTTPS (default: https when domain set)
  --caddy / --no-caddy       Install/skip Caddy web server (default: install)
  --session-mode <mode>      New install: single or multi (default: multi).
                             On an installed instance it must match the saved
                             mode; change modes with: zylos session-mode switch.
                             Installed without a saved mode: multi is left to the
                             automatic migration; single is saved and kept.

Non-interactive mode:
  Automatically enabled when stdin is not a TTY, or CI=true / NONINTERACTIVE=1
  is set. Use -y to force non-interactive in a terminal. Flags and env vars
  provide values; unfilled fields use sensible defaults.

Environment variables:
  ZYLOS_UPSTREAM_CONFIG (local file, HTTPS profile URL, or direct)
  CLAUDE_CODE_OAUTH_TOKEN, ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN,
  ANTHROPIC_BASE_URL, OPENAI_BASE_URL, ZYLOS_RUNTIME,
  OPENAI_API_KEY (or CODEX_API_KEY), ZYLOS_DOMAIN, ZYLOS_PROTOCOL

  Resolution: CLI flag > env var > .env/config.json > interactive prompt
  Claude credential exception: environment variables do not override credentials already in .env.

Note: --setup-token, --api-key and --auth-token are mutually exclusive.
  Official Anthropic API keys require sk-ant-; custom endpoints accept other formats.
  These flag values (and --codex-api-key) are visible in process listings.
  On shared systems, prefer environment variables instead:
    CLAUDE_CODE_OAUTH_TOKEN=... zylos init
`);
}

// ── Main init command ───────────────────────────────────────────

export async function chooseInitRuntime(choose = promptChoice) {
  const index = await choose('  Which agent runtime would you like to use?', SUPPORTED_RUNTIMES.map(runtimeDisplayName));
  return SUPPORTED_RUNTIMES[index - 1];
}

async function upgradeInitDatabases(options) {
  const { upgradeSelfCore } = await import('./component.js');
  return upgradeSelfCore(options);
}

export function persistInitRuntime(existingRuntime, selectedRuntime, {
  guard = assertNoUpgrade, write = updateZylosConfigLocked,
} = {}) {
  if (existingRuntime === selectedRuntime) return;
  if (existingRuntime) guard();
  write({ set: { runtime: selectedRuntime } });
}

export async function initCommand(args, { upgrade = upgradeInitDatabases, withUpstream = run => run(), guard = assertNoUpgrade } = {}) {
  const opts = parseInitFlags(args);

  // --help: print usage and exit
  if (opts.help) {
    printInitHelp();
    return;
  }

  // Read configuration before any write, then reload it if the upgrade changes it.
  let existingConfig = readZylosConfigOrThrow();
  const requestedRuntime = opts.runtime || process.env.ZYLOS_RUNTIME;
  if (existingConfig.runtime && requestedRuntime && existingConfig.runtime !== requestedRuntime) guard();
  if (detectInstallState() === 'complete' && !fs.existsSync(path.join(CONFIG_DIR, 'upgrade', 'active.json'))) {
    const { getCurrentVersion, pendingDatabaseMigrations } = await import('../lib/self-upgrade.js');
    let pending = [];
    try {
      pending = pendingDatabaseMigrations({ zylosDir: ZYLOS_DIR, installedRoot: PACKAGE_ROOT });
    } catch (cause) {
      const installed = getCurrentVersion();
      const version = installed.success ? installed.version : '"$(zylos --version)"';
      console.warn(`Warning: Database version check failed: ${upgradeFailureMessage(cause)}. After init repairs the installation, run: zylos upgrade --self --version ${version} --yes`);
    }
    if (pending.length) {
      const installed = getCurrentVersion();
      if (!installed.success) throw new Error(installed.error);
      if (!await upgrade({ version: installed.version, skipConfirm: true })) {
        process.exitCode ||= 1;
        return;
      }
      existingConfig = readZylosConfigOrThrow();
    }
  }

  return withUpstream(() => runInit(args, opts, existingConfig, guard));
}

async function runInit(args, opts, existingConfig, guard) {
  // An installed instance keeps its mode; refuse a different --session-mode before any change.
  const sessionModeConflict = await initSessionModeConflict(opts.sessionMode, detectInstallState());
  if (sessionModeConflict) {
    console.error(`${error(`Error [${sessionModeConflict.code}]: ${sessionModeConflict.message}`)}`);
    process.exit(1);
  }

  const explicitBaseFlag = args.find(flag => flag === '--base-url' || flag === '--codex-base-url');
  // Resolve from environment variables
  const initialDefaults = existingConfig.default_credentials ?? {};
  const initialRuntime = opts.runtime || existingConfig.runtime || DEFAULT_RUNTIME;
  const initialSavedDefault = Boolean(initialDefaults[initialRuntime]
    && initialDefaults[initialRuntime] !== 'builtin'
    && savedMetadata(ZYLOS_DIR).some(meta => meta.id === initialDefaults[initialRuntime]));
  await resolveFromEnv(opts, { savedDefaults: { [initialRuntime]: initialSavedDefault } });

  // Validate options
  const configuredRuntime = opts.runtime || existingConfig.runtime;
  const validationErr = validateInitInput({ ...opts, runtime: configuredRuntime });
  if (validationErr) {
    console.error(`${error(`Error: ${validationErr}`)}`);
    process.exit(1);
  }

  if (explicitBaseFlag && configuredRuntime && (await getRuntime(configuredRuntime)).auth.saveBaseUrl === UNSUPPORTED) {
    console.error(error(`Error: ${explicitBaseFlag} is not supported for ${configuredRuntime}`));
    process.exit(1);
  }

  // Non-interactive mode: explicit -y, no TTY on stdin, or CI environment
  const skipConfirm = opts.yes ||
    !process.stdin.isTTY ||
    process.env.CI === 'true' ||
    process.env.NONINTERACTIVE === '1';
  const quiet = opts.quiet;

  // Track exit code: 0 = success, 1 = fatal, 2 = partial success
  let exitCode = 0;

  // Root sandbox — Claude Code refuses --dangerously-skip-permissions as root
  // unless IS_SANDBOX=1 is set. Auto-set it so root users (e.g. Docker) just work.
  if (process.getuid?.() === 0 && !process.env.IS_SANDBOX) {
    process.env.IS_SANDBOX = '1';
  }

  if (!quiet) {
    console.log(`\n${heading('Welcome to Zylos!')} Let's set up your AI assistant.\n`);
  }

  // Security consent — first-time install only, skip on re-init, silent mode,
  // or when already accepted in install.sh (--skip-consent)
  if (!skipConfirm && !opts.skipConsent && detectInstallState() !== 'complete') {
    if (!quiet) {
      console.log(yellow(bold('  ◆ Security Notice')));
      console.log(dim('  ┌────────────────────────────────────────────────────────┐'));
      console.log(dim('  │                                                        │'));
      console.log(`  ${dim('│')}  ${dim('Zylos currently assumes a trusted environment.')}     ${dim('│')}`);
      console.log(`  ${dim('│')}  ${dim('It runs with full system access as the current')}     ${dim('│')}`);
      console.log(`  ${dim('│')}  ${dim('user — it can execute commands, read/write')}          ${dim('│')}`);
      console.log(`  ${dim('│')}  ${dim('files, and access the network on your behalf.')}      ${dim('│')}`);
      console.log(dim('  │                                                        │'));
      console.log(`  ${dim('│')}  ${yellow('⚠ Dangerous: If untrusted people can reach')}         ${dim('│')}`);
      console.log(`  ${dim('│')}  ${yellow('this machine or talk to the bot, they can')}          ${dim('│')}`);
      console.log(`  ${dim('│')}  ${yellow('execute anything as your user.')}                     ${dim('│')}`);
      console.log(dim('  │                                                        │'));
      console.log(dim('  └────────────────────────────────────────────────────────┘'));
      console.log('');
      console.log('  Only continue if you understand the risks and trust');
      console.log('  the environment you are installing on.');
      console.log('');
    }
    const accepted = await promptYesNo('  I understand and want to continue [Y/n]: ', true);
    if (!accepted) {
      console.log(`\n${dim('Installation cancelled. No changes were made.')}`);
      process.exit(130); // 130 = user cancellation (same as Ctrl+C convention)
    }
    if (!quiet) console.log('');
  }

  // Preflight can perform a database upgrade. Recheck before prerequisite installation.
  if (existingConfig.runtime && existingConfig.runtime !== configuredRuntime) guard();

  // Step 1: Check prerequisites (always, even on re-init)
  if (!quiet) console.log(heading('Checking prerequisites...'));

  const nodeCheck = checkNodeVersion();
  if (!nodeCheck.ok) {
    console.error(`  ${error(`Node.js ${nodeCheck.version} (requires ${nodeCheck.required})`)}`);
    console.error(`    ${dim('Please upgrade Node.js and try again.')}`);
    process.exit(1);
  }
  if (!quiet) console.log(`  ${success(`Node.js ${nodeCheck.version}`)}`);

  // Step 2: Check/install tmux
  if (optionalToolPath('tmux')) {
    if (!quiet) console.log(`  ${success('tmux installed')}`);
  } else {
    if (!quiet) console.log(`  ${error('tmux not found')}`);
    if (!quiet) console.log(`    ${cyan('Installing tmux...')}`);
    if (installSystemPackage('tmux')) {
      if (!quiet) console.log(`  ${success('tmux installed')}`);
    } else {
      console.error(`  ${error('Failed to install tmux')}`);
      console.error(`    ${dim('Install manually: brew install tmux (macOS) / apt install tmux (Linux)')}`);
      process.exit(1);
    }
  }

  // Step 3: Check/install git
  if (optionalToolPath('git')) {
    if (!quiet) console.log(`  ${success('git installed')}`);
  } else {
    if (!quiet) console.log(`  ${error('git not found')}`);
    if (!quiet) console.log(`    ${cyan('Installing git...')}`);
    if (installSystemPackage('git')) {
      if (!quiet) console.log(`  ${success('git installed')}`);
    } else {
      console.error(`  ${error('Failed to install git')}`);
      console.error(`    ${dim('Install manually: brew install git (macOS) / apt install git (Linux)')}`);
      process.exit(1);
    }
  }

  // Step 4: Check/install PM2
  if (optionalToolPath('pm2')) {
    if (!quiet) console.log(`  ${success('PM2 installed')}`);
  } else {
    if (!quiet) console.log(`  ${error('PM2 not found')}`);
    if (!quiet) console.log(`    ${cyan('Installing pm2...')}`);
    if (installGlobalPackage('pm2')) {
      if (!quiet) console.log(`  ${success('PM2 installed')}`);
    } else {
      console.error(`  ${error('Failed to install PM2')}`);
      console.error(`    ${dim('Install manually: npm install -g pm2')}`);
      process.exit(1);
    }
  }

  // Step 4.5: Select agent runtime
  // Resolution: --runtime flag > ZYLOS_RUNTIME env > existing config > interactive prompt
  const existingRuntime = existingConfig.runtime;
  let selectedRuntime = configuredRuntime || null;
  if (!selectedRuntime) {
    if (!skipConfirm) {
      if (!quiet) console.log('');
      selectedRuntime = await chooseInitRuntime();
    } else {
      selectedRuntime = DEFAULT_RUNTIME; // backward-compatible default for non-interactive mode
    }
  }
  if (!quiet && !existingRuntime) {
    console.log(`  ${success(`Runtime: ${runtimeDisplayName(selectedRuntime)}`)}`);
  }

  // Prepare the required CLIs and authenticate the selected runtime.
  const preparedRuntimes = [...new Set([...alwaysInstalledIds(), selectedRuntime])];
  const preparation = await prepareInitRuntimeClis({ runtimes: preparedRuntimes });
  if (preparation.failed.length) exitCode = 1;
  reportInitPreparation(preparation);
  const installState = detectInstallState();
  if (installState === 'incomplete' && !skipConfirm) {
    const answer = await prompt('Continue previous installation or start fresh? [c/f] (c): ');
    if (answer.toLowerCase() === 'f') resetManagedState();
  }
  createDirectoryStructure();
  const initialSkillSync = syncCoreSkills();
  if (initialSkillSync.error) preparation.failed.push({ item: 'core.skills', message: initialSkillSync.error });
  let sessionModeKeyPresent = true;
  if (installState === 'complete' && opts.sessionMode) {
    // The running supervisor may have opened a mode switch since the first check: check again right before writing.
    const refusal = await initSessionModeConflict(opts.sessionMode, installState);
    if (refusal) {
      console.error(`${error(`Error [${refusal.code}]: ${refusal.message}`)}`);
      process.exit(1);
    }
    sessionModeKeyPresent = readSessionMode().keyPresent;
  }
  const sessionModeUpdate = initSessionModeUpdate(installState, opts.sessionMode, { keyPresent: sessionModeKeyPresent });
  if (sessionModeUpdate) updateZylosConfigLocked(sessionModeUpdate);
  await ensureNewSessionThresholdDefaults();
  try { await deployTemplates({ freshInstall: installState === 'fresh' }); }
  catch (error) { preparation.failed.push({ item: 'templates', message: error.message }); }
  await prepareInitRuntimeAssets({ result: preparation, runtimes: preparedRuntimes });
  reportInitPreparation({ ...preparation, notices: [] });
  if (preparation.failed.length) exitCode = 1;
  await ensureInitMemoryMigration({ freshInstall: installState === 'fresh' });
  const installedRuntimes = await Promise.all(preparation.installed.map(getRuntime));
  const localBinInstalled = installedRuntimes.some(rt => rt.install.installsToLocalBin === true);
  const existingDefaults = existingConfig.default_credentials ?? {};
  const savedDefault = Boolean(existingDefaults[selectedRuntime] && existingDefaults[selectedRuntime] !== 'builtin'
    && savedMetadata(ZYLOS_DIR).some(meta => meta.id === existingDefaults[selectedRuntime]));
  const resolveAddress = async (_kind, explicit) => {
    if (explicit) return explicit;
    if (savedDefault) return savedMetadata(ZYLOS_DIR).find(meta => meta.id === existingDefaults[selectedRuntime])?.baseUrl ?? null;
    const { credentials } = await getRuntime(selectedRuntime);
    return credentials.builtinBaseUrl?.({ root: ZYLOS_DIR }) ?? null;
  };
  const authentication = await runInitAuthentication(opts, { runtime: selectedRuntime, skipConfirm, quiet, savedDefault, resolveAddress });
  const authenticationState = consumeInitAuthenticationResult(authentication, exitCode);
  if (authenticationState.shouldStop) return;
  exitCode = authenticationState.exitCode;

  // Prepare first-launch acceptance even if credentials will be configured later.
  const selectedAdapter = await findRuntime(selectedRuntime);
  const preAccept = selectedAdapter?.launch.preAccept;
  if (selectedAdapter && preAccept !== UNSUPPORTED && preAccept()) {
    if (!quiet) console.log(`  ${success('Claude Code terms pre-accepted')}`);
  }
  for (const message of credentialFilePermissionWarnings((await getRuntime(selectedRuntime)).auth.credentialFiles())) {
    console.warn(`  ${warn(message)}`);
  }

  if (!quiet) console.log('');

  const others = preparedRuntimes.filter(id => id !== selectedRuntime);
  const nonSelectedHint = `Non-selected runtime: use ${others.map(id => `zylos auth ${id}`).join(' or ')} when needed.`;

  // Re-init: skip directory creation, just sync + deploy + start
  if (installState === 'complete') {
    if (!quiet) console.log(`${dim('Zylos is already initialized at')} ${bold(ZYLOS_DIR)}\n`);

    // Ensure bin directory and PATH are configured (idempotent)
    fs.mkdirSync(BIN_DIR, { recursive: true });
    if (ensureBinInPath()) {
      if (!quiet) console.log(success('Added ~/zylos/bin to PATH'));
    }

    const syncResult = syncCoreSkills();
    try { deployUpgradeBootstrap(ZYLOS_DIR); }
    catch (error) { console.warn('Warning: file-only upgrade recovery bootstrap unavailable: ' + error.message); }
    if (!quiet) {
      if (syncResult.updated.length > 0) {
        console.log(`${success('Core Skills updated:')} ${syncResult.updated.join(', ')}`);
      }
      if (syncResult.installed.length > 0) {
        console.log(`${success('Core Skills installed:')} ${syncResult.installed.join(', ')}`);
      }
    }

    // Persist the selected runtime baseline.
    persistInitRuntime(existingRuntime, selectedRuntime, { guard });

    // Ensure new-session thresholds are explicitly set in config (idempotent)
    await ensureNewSessionThresholdDefaults();

    if (!quiet) console.log(heading('Deploying templates...'));
    // Assets were prepared for both runtimes before selected-runtime auth.
    console.log(nonSelectedHint);

    return continueInitAfterPersistence(authentication.pending, async () => {
      // Timezone: use resolved value or show current
      if (!quiet) console.log(heading('Checking timezone...'));
      await configureTimezone(skipConfirm, true, opts.timezone, quiet);

      // Caddy setup (idempotent — skips if already configured)
      if (!quiet) console.log(heading('Checking Caddy...'));
      const caddyOk = await setupCaddy(skipConfirm, opts);
      if (!caddyOk && opts.caddy !== false && opts.domain) {
        exitCode = exitCode || 2; // optional step failed — don't downgrade a fatal (1)
      }

      if (!quiet) console.log(heading('Starting services...'));
      const { dashboardAccess, servicesStarted } = await startServicesWithDashboard(opts);
      if (servicesStarted > 0) {
        setupPm2Startup();
        if (!quiet) console.log(`\n${green(`${servicesStarted} service(s) started.`)} ${dim('Run "zylos status" to check.')}`);
      } else {
        if (!quiet) console.log(`\n${dim('No services to start.')}`);
      }
      await ensureInitLogRotation({ quiet });

      if (!authentication.authenticated && !quiet) {
        console.log(`\n${warn(`${runtimeDisplayName(selectedRuntime)} is not authenticated.`)}`);
        console.log(`  ${dim(`Run "zylos auth ${selectedRuntime}" to authenticate.`)}`);
      }
      printDashboardInfo(dashboardAccess);
      if (!quiet) console.log(`\n${dim('Use "zylos add <component>" to add components.')}`);
      if (exitCode) process.exit(exitCode);
    });
  }

  // Step 6: Create directory structure
  if (!quiet) {
    console.log(`${dim('Install directory:')} ${bold(ZYLOS_DIR)}`);
    console.log(`\n${heading('Setting up...')}`);
  }
  createDirectoryStructure();
  if (!quiet) console.log(`  ${success('Created directory structure')}`);

  // Configure PATH for ~/zylos/bin
  if (ensureBinInPath()) {
    if (!quiet) console.log(`  ${success('Added ~/zylos/bin to PATH')}`);
  }

  // Persist runtime selection after successful install (guard: only on change)
  persistInitRuntime(existingRuntime, selectedRuntime, { guard });

  // Seed the configured model defaults through the shared per-model policy.
  await seedFreshInstallNewSessionThresholdDefault();
  updateZylosConfigLocked({ setIfAbsent: { session_mode: 'multi' } });

  // Step 7: Assets and data migrations are already prepared.
  // Assets and W7 were prepared before selected-runtime auth.
  console.log(nonSelectedHint);

  return continueInitAfterPersistence(authentication.pending, async () => {
    // Step 8: Configure timezone
    if (!quiet) console.log(`\n${heading('Timezone configuration...')}`);
    await configureTimezone(skipConfirm, false, opts.timezone, quiet);

    // Step 9: Sync Core Skills
    const syncResult = syncCoreSkills();
    try { deployUpgradeBootstrap(ZYLOS_DIR); }
      catch (error) { console.warn('Warning: file-only upgrade recovery bootstrap unavailable: ' + error.message); }
    if (!quiet) {
      if (syncResult.error) {
        console.log(`  ${warn(syncResult.error)}`);
      } else {
        const counts = [`${syncResult.installed.length} installed`, `${syncResult.updated.length} updated`];
        console.log(`  ${success(`Core Skills synced (${counts.join(', ')})`)}`);
        for (const name of syncResult.installed) {
          console.log(`    ${green('+')} ${bold(name)}`);
        }
      }
    }

    // Step 10: Caddy web server setup
    if (!quiet) console.log(`\n${heading('HTTPS setup...')}`);
    const caddyOk = await setupCaddy(skipConfirm, opts);
    if (!caddyOk && opts.caddy !== false && opts.domain) {
      exitCode = exitCode || 2; // optional step failed — don't downgrade a fatal (1)
    }


    // Step 11: Start services
    if (!quiet) console.log(`\n${heading('Starting services...')}`);
    const { dashboardAccess, servicesStarted } = await startServicesWithDashboard(opts);

    if (servicesStarted > 0) {
      setupPm2Startup();
    }
    await ensureInitLogRotation({ quiet });

    // Done
    if (!quiet) {
      console.log(exitCode === 1 ? '\nZylos initialization partially completed (部分完成).\n' : `\n${success(bold('Zylos initialized successfully!'))}\n`);
    }

    if (servicesStarted > 0 && !quiet) {
      console.log(`${green(`${servicesStarted} service(s) started.`)} ${dim('Run "zylos status" to check.')}\n`);
    }

    printDashboardInfo(dashboardAccess);

    if (localBinInstalled) {
      // Auto-add ~/.local/bin to shell profile so future shell sessions find the installed executable
      ensureLocalBinInProfile();
    }

    if (!quiet) {
      if (!authentication.authenticated && authentication.unauthenticatedBox?.length) {
        // Yellow warning box — same treatment regardless of whether a credential
        // was attempted or not. Auth is required; Next steps without it is misleading.
        console.log('');
        console.log(yellow('  ┌────────────────────────────────────────────────────────┐'));
        console.log(yellow('  │                                                        │'));
        for (const line of authentication.unauthenticatedBox) {
          console.log(yellow(`  │  ${line}│`));
        }
        console.log(yellow('  │                                                        │'));
        console.log(yellow('  └────────────────────────────────────────────────────────┘'));
        console.log('');
      } else if (authentication.authenticated) {
        console.log(`\n${heading('Next steps:')}`);
        console.log(`  ${bold('zylos add telegram')}    ${dim('# Add Telegram bot')}`);
        console.log(`  ${bold('zylos add lark')}        ${dim('# Add Lark bot')}`);
        console.log(`  ${bold('zylos status')}          ${dim('# Check service status')}`);
        console.log('');
      }
    }

    if (exitCode) process.exit(exitCode);
  });
}
