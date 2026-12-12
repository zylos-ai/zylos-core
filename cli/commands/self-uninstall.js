import { toolPath } from '../../skills/comm-bridge/scripts/tool-paths.js';
/**
 * zylos uninstall --self — Remove zylos entirely from the system.
 *
 * Design: https://github.com/zylos-ai/zylos-core/issues/212
 *
 * Phase 1: Stop services (tmux sessions + PM2 zylos services)
 * Phase 2: Uninstall the zylos npm package
 * Phase 3: Clean shell profile PATH entries
 * Phase 4: Optional cleanup (PM2 and runtime CLIs), skipped with --force
 * Phase 5: Remove the data directory only with --purge, confirmed unless forced
 */

import { savePm2ProcessList } from '../lib/pm2-save.js';
import fs from 'node:fs';
import { removeOwnedTree } from '../../skills/comm-bridge/scripts/remove-owned-tree.js';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { ZYLOS_DIR } from '../lib/config.js';
import { getRuntime, SUPPORTED_RUNTIMES } from '../lib/runtime/index.js';
import { UNSUPPORTED } from '../lib/runtime/contract.js';
import { bold, dim, green, red, cyan, success, warn, heading } from '../lib/colors.js';
import { promptYesNo } from '../lib/prompts.js';
import { commandExists } from '../lib/shell-utils.js';
import { TMUX_COMMAND as C } from '../lib/runtime/tmux-protocol.js';
import { tmuxClientArgs, isTmuxDirectoryError } from '../lib/runtime/tmux-client-args.js';

// Kill both known runtime sessions on uninstall regardless of which is active
const TMUX_SESSIONS = ['claude-main', 'codex-main'];

export async function selfUninstall(args) {
  const force = args.includes('--force') || args.includes('-f');
  const purge = args.includes('--purge');

  console.log();
  console.log(heading('Zylos Uninstall'));
  console.log();

  // ── Summary ──────────────────────────────────────────
  console.log(bold('This will:'));
  console.log(`  1. Stop all zylos services (tmux + PM2)`);
  console.log(`  2. Uninstall the ${cyan('zylos')} npm package`);
  console.log(`  3. Clean shell PATH entries`);
  const dataDir = cyan(ZYLOS_DIR);
  if (purge) {
    console.log(`  4. Remove ${dataDir} data directory${force ? '' : ' if confirmed'}`);
  } else {
    console.log(`  4. Preserve ${dataDir} data directory`);
  }
  if (!force) {
    console.log(`  5. Optionally remove PM2, Claude CLI, and/or Codex CLI`);
  }
  console.log();
  console.log(dim('This will NOT remove Node.js or nvm.'));
  console.log();

  // ── Confirmation ─────────────────────────────────────
  if (!force) {
    const confirmed = await promptYesNo(
      red(bold('Are you sure you want to uninstall zylos? [y/N] '))
    );
    if (!confirmed) {
      console.log('\nCancelled.');
      return;
    }
    console.log();
  }

  // ── Phase 1: Stop Services ───────────────────────────
  console.log(heading('Phase 1: Stopping services'));

  killTmuxSession();
  stopZylosPm2Services();

  console.log(success('Services stopped'));
  console.log();

  // ── Phase 4: Optional cleanup (ask BEFORE removing ~/zylos/) ──
  let removePm2 = false;
  const removeRuntimeClis = [];

  if (!force) {
    console.log(heading('Optional cleanup'));
    console.log(dim('These tools were installed for zylos but may be used by other software.'));
    console.log();

    if (commandExists('pm2')) {
      removePm2 = await promptYesNo(
        `  Remove PM2? ${dim('(npm uninstall -g pm2 + remove ~/.pm2)')} [y/N] `
      );
    }

    for (const id of SUPPORTED_RUNTIMES) {
      const rt = await getRuntime(id);
      const uninstall = rt.install.uninstall;
      if (uninstall === UNSUPPORTED || rt.identity.findExecutable() === null) continue;
      if (await promptYesNo(`  Remove ${uninstall.label}? ${dim(`(${uninstall.detail})`)} [y/N] `)) {
        removeRuntimeClis.push(uninstall);
      }
    }
    console.log();
  }

  // ── Phase 2: Uninstall npm package ───────────────────
  console.log(heading('Phase 2: Uninstalling zylos package'));

  const npmOk = npmUninstallGlobal('zylos');
  if (npmOk) {
    console.log(success('zylos package uninstalled'));
  } else {
    console.log(warn('Could not uninstall zylos package (may already be removed)'));
  }
  console.log();

  // ── Phase 3: Clean shell config ──────────────────────
  console.log(heading('Phase 3: Cleaning shell config'));

  const profilesCleaned = cleanShellProfiles();
  if (profilesCleaned.length > 0) {
    console.log(success(`Shell profiles cleaned: ${profilesCleaned.join(', ')}`));
  } else {
    console.log(dim('  No shell profile changes needed'));
  }
  console.log();

  // ── Execute phase 4 choices ──────────────────────────
  if (removePm2) {
    console.log(dim('Removing PM2...'));
    uninstallPm2();
    console.log(success('PM2 removed'));
  }

  for (const { label, npmPackage, dataDir } of removeRuntimeClis) {
    console.log(dim(`Removing ${label}...`));
    npmUninstallGlobal(npmPackage);
    removeDirectory(path.join(os.homedir(), dataDir));
    console.log(success(`${label} removed`));
  }

  // ── Phase 5: Data directory removal (explicit opt-in) ──
  if (await confirmDataRemoval({ force, purge })) {
    if (removeDirectory(ZYLOS_DIR)) console.log(success('zylos data directory removed'));
    else console.log(warn(`Data directory retained at ${ZYLOS_DIR}`));
  } else {
    console.log(dim(`  Data directory preserved at ${cyan(ZYLOS_DIR)}`));
    console.log(dim(`  You can remove ${cyan(ZYLOS_DIR)} later.`));
  }

  // ── Done ─────────────────────────────────────────────
  console.log();
  console.log(green(bold('Zylos has been uninstalled.')));

  const shell = (process.env.SHELL || '').split('/').pop() || 'bash';
  const rcFile = shell === 'zsh' ? '~/.zshrc' : '~/.bashrc';
  if (profilesCleaned.length > 0) {
    console.log(dim(`Restart your shell or run: source ${rcFile}`));
  }
}

export async function confirmDataRemoval({ force, purge }) {
  if (!purge) return false;
  if (force) return true;

  console.log();
  console.log(heading('Data directory'));
  console.log(red(bold(`  ⚠  WARNING: ${ZYLOS_DIR} contains your memory, skills, and configuration.`)));
  console.log(red(bold('     This data cannot be recovered once deleted.')));
  console.log();
  return promptYesNo(red(bold(`  Delete ${ZYLOS_DIR} permanently? [y/N] `)));
}

// ── Phase 1 helpers ──────────────────────────────────────

/**
 * Kill all known runtime tmux sessions (claude-main, codex-main).
 */
function killTmuxSession() {
  for (const session of TMUX_SESSIONS) {
    try {
      execFileSync(toolPath('tmux'), [...tmuxClientArgs({ utf8: false }), C.killSession, '-t', session], { stdio: 'pipe' });
      console.log(`  Killed tmux session ${dim(session)}`);
    } catch (error) {
      if (isTmuxDirectoryError(error)) throw error;
      // Session not found — normal
    }
  }
}

/**
 * Identify and remove all zylos-managed PM2 services.
 * Detection: a PM2 process is zylos-managed if its exec_path or cwd
 * falls under ~/zylos/.
 * @returns {boolean} true if PM2 was available and services were cleaned
 */
function stopZylosPm2Services() {
  if (!commandExists('pm2')) {
    console.log(`  ${dim('PM2 not found, skipping')}`);
    return false;
  }

  let processes;
  try {
    const result = spawnSync(toolPath('pm2'), ['jlist'], { encoding: 'utf8', stdio: 'pipe' });
    const parsed = JSON.parse(result.stdout);
    if (!Array.isArray(parsed)) throw new Error('not an array');
    processes = parsed;
  } catch {
    console.log(`  ${dim('Could not read PM2 process list')}`);
    return false;
  }

  const zylosProcesses = processes.filter((p) => {
    const exec = p.pm2_env?.pm_exec_path || '';
    const cwd = p.pm2_env?.pm_cwd || '';
    return isUnderZylos(exec) || isUnderZylos(cwd);
  });

  if (zylosProcesses.length === 0) {
    console.log(`  ${dim('No zylos PM2 services found')}`);
    return true;
  }

  for (const p of zylosProcesses) {
    try {
      execFileSync(toolPath('pm2'), ['delete', p.name], { stdio: 'pipe' });
      console.log(`  Removed PM2 service ${dim(p.name)}`);
    } catch {
      console.log(`  ${dim(`Could not remove ${p.name}`)}`);
    }
  }

  // Save so pm2 resurrect won't restore them.
  // --force is needed because pm2 refuses to save an empty process list by default.
  try {
    savePm2ProcessList({save: () => execFileSync(toolPath('pm2'), ['save', '--force'], { stdio: 'pipe' })});
  } catch {
    // non-fatal
  }

  return true;
}

/**
 * Check if a path is under the zylos directory.
 */
function isUnderZylos(filePath) {
  if (!filePath) return false;
  return filePath === ZYLOS_DIR || filePath.startsWith(ZYLOS_DIR + '/');
}

// ── Phase 2 helpers ──────────────────────────────────────

/**
 * Run npm uninstall -g for a package.
 * @returns {boolean} true if successful
 */
function npmUninstallGlobal(pkg) {
  try {
    execFileSync(toolPath('npm'), ['uninstall', '-g', pkg], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

// ── Phase 3 helpers ──────────────────────────────────────

/**
 * Remove zylos-related PATH entries from shell profile files.
 * Removes lines containing "zylos" that modify PATH or were added by zylos.
 * @returns {string[]} list of profile files that were modified
 */
function cleanShellProfiles() {
  const homedir = os.homedir();
  const profiles = ['.bashrc', '.zshrc', '.profile', '.bash_profile'];
  const modified = [];

  for (const name of profiles) {
    const filePath = path.join(homedir, name);
    let content;
    try {
      content = fs.readFileSync(filePath, 'utf8');
    } catch {
      continue; // file doesn't exist
    }

    // Remove lines added by zylos (the comment + the export line)
    const original = content;
    const lines = content.split('\n');
    const filtered = lines.filter((line) => {
      // Remove "# Added by zylos" comment lines
      if (/^#\s*added by zylos/i.test(line)) return false;
      // Remove PATH exports that reference zylos directories
      if (/export\s+PATH=.*zylos/i.test(line)) return false;
      return true;
    });

    if (filtered.length === lines.length) continue; // nothing removed

    // Clean up consecutive blank lines left behind by removal
    content = filtered.join('\n').replace(/\n{3,}/g, '\n\n');

    if (content !== original) {
      fs.writeFileSync(filePath, content);
      modified.push(`~/${name}`);
    }
  }

  return modified;
}

/**
 * Remove the zylos directory.
 */
function removeDirectory(dirPath) {
  try {
    if (!fs.lstatSync(dirPath, { throwIfNoEntry: false })) return true;
    const root = fs.realpathSync(path.dirname(dirPath));
    removeOwnedTree(root, path.join(root, path.basename(dirPath)));
    return true;
  } catch (err) {
    console.log(warn(`Could not fully remove ${dirPath}: ${err.message}`));
    return false;
  }
}

// ── Phase 4 helpers ──────────────────────────────────────

/**
 * Fully remove PM2: unstartup, uninstall, remove data dir.
 */
function uninstallPm2() {
  // Remove startup hook
  try {
    // pm2 unstartup outputs a sudo command that needs to be run
    const result = spawnSync(toolPath('pm2'), ['unstartup'], { encoding: 'utf8', stdio: 'pipe' });
    const sudoCmd = (result.stdout + result.stderr).match(/sudo .+/)?.[0];
    if (sudoCmd) {
      spawnSync('bash', ['-c', sudoCmd], { stdio: 'pipe' });
    }
  } catch {
    // non-fatal
  }

  // Kill PM2 daemon
  try {
    execFileSync(toolPath('pm2'), ['kill'], { stdio: 'pipe' });
  } catch {
    // non-fatal
  }

  npmUninstallGlobal('pm2');

  // Remove PM2 data directory
  const pm2Dir = path.join(os.homedir(), '.pm2');
  removeDirectory(pm2Dir);
}
