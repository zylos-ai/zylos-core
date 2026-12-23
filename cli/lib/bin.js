/**
 * Bin symlink management for SKILL.md `bin` field.
 *
 * Creates and removes symlinks in ~/zylos/bin/ so component CLIs
 * are available on $PATH.
 */

import fs from 'node:fs';
import path from 'node:path';
import { BIN_DIR } from './config.js';

const reserved = new Set(['pm2', 'tmux', 'git', 'npm', 'node', 'ps', 'zylos', 'bwrap']);

function validName(name) {
  return /^[a-z0-9][a-z0-9._-]*$/.test(name) && !reserved.has(name);
}

function localFile(dir, file) {
  try {
    const target = fs.realpathSync(file);
    if (target.startsWith(fs.realpathSync(dir) + path.sep) && fs.statSync(target).isFile()) return target;
  } catch { /* missing or inaccessible */ }
  return null;
}

export function validBinEntry(name, script) {
  return validName(name) && typeof script === 'string' && !path.isAbsolute(script);
}

export function resolveBinTarget(skillDir, script) {
  return localFile(skillDir, path.join(skillDir, script));
}

export function makeBinExecutable(target, { normalizeMode = false } = {}) {
  if (normalizeMode || !(fs.statSync(target).mode & 0o100)) fs.chmodSync(target, 0o755);
}

function registeredBinOwner(components, root, name, link, target) {
  return Object.entries(components).some(([component, entry]) => {
    const directory = entry?.skillDir || path.join(root, '.claude/skills', component);
    return entry?.bin?.[name] === link && localFile(directory, target) !== null;
  });
}

export function binWarnings(components) {
  const warnings = [];
  for (const [component, info] of Object.entries(components)) {
    for (const [name, link] of Object.entries(info.bin ?? {})) {
      if (!validName(name) || link !== path.join(BIN_DIR, name) ||
          !fs.lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink() ||
          !registeredBinOwner(components, path.dirname(BIN_DIR), name, link, link)) {
        warnings.push('Invalid bin link for ' + component + ': ' + JSON.stringify(name));
      }
    }
  }
  return warnings;
}

/**
 * Create symlinks in BIN_DIR for each entry in the SKILL.md `bin` field.
 *
 * @param {string} skillDir - Absolute path to the component's skill directory
 * @param {object} binField - e.g. { "zylos-browser": "src/cli.js" }
 * @returns {object|null} Mapping of command names to symlink paths, or null if nothing to link
 */
export function linkBins(skillDir, binField, { binDir = BIN_DIR, exclusive = false, created = [], components = {} } = {}) {
  if (!binField || typeof binField !== 'object' || Object.keys(binField).length === 0) {
    return null;
  }

  fs.mkdirSync(binDir, { recursive: true });

  const result = {};

  for (const [cmdName, scriptPath] of Object.entries(binField)) {
    if (!validBinEntry(cmdName, scriptPath)) {
      console.log('  Warning: invalid bin entry ' + JSON.stringify(cmdName));
      continue;
    }
    const target = resolveBinTarget(skillDir, scriptPath);
    const link = path.join(binDir, cmdName);

    if (!target) {
      console.log('  Warning: invalid bin target for ' + cmdName);
      continue;
    }

    if (exclusive) {
      const existing = fs.lstatSync(link, { throwIfNoEntry: false });
      const existingTarget = existing?.isSymbolicLink() ? path.resolve(binDir, fs.readlinkSync(link)) : null;
      if (existing && existingTarget !== target &&
          !(existingTarget && registeredBinOwner(components, path.dirname(binDir), cmdName, link, existingTarget))) {
        throw Object.assign(new Error(`Host command already exists: ${cmdName}`), { code: 'bin_conflict' });
      }
      makeBinExecutable(target);
      if (!existing) {
        fs.symlinkSync(target, link);
        created.push({ name: cmdName, target });
      }
      result[cmdName] = link;
      continue;
    }

    // Make target executable
    try {
      makeBinExecutable(target, { normalizeMode: true });
    } catch (err) {
      console.log(`  Warning: could not chmod ${target}: ${err.message}`);
    }

    // Remove existing file/symlink at link path
    try {
      const stat = fs.lstatSync(link);
      if (stat) {
        if (stat.isSymbolicLink()) {
          const existing = fs.readlinkSync(link);
          if (existing !== target) {
            console.log(`  Warning: overwriting existing bin link ${cmdName} (was ${existing})`);
          }
        } else {
          console.log(`  Warning: overwriting non-symlink file at ${link}`);
        }
        fs.unlinkSync(link);
      }
    } catch {
      // lstat throws ENOENT if nothing exists — that's fine
    }

    // Create symlink
    fs.symlinkSync(target, link);
    result[cmdName] = link;
  }

  return Object.keys(result).length > 0 ? result : null;
}

/**
 * Remove bin symlinks previously created for a component.
 *
 * @param {object} binEntries - From components.json, e.g. { "zylos-browser": "/home/.../bin/zylos-browser" }
 */
export function unlinkBins(binEntries, skillDir) {
  if (!skillDir) return;
  for (const [name, link] of Object.entries(binEntries ?? {})) {
    if (typeof link !== 'string' || path.dirname(link) !== BIN_DIR || path.basename(link) !== name) continue;
    try {
      if (!fs.lstatSync(link).isSymbolicLink()) continue;
      const target = path.resolve(BIN_DIR, fs.readlinkSync(link));
      const directory = fs.realpathSync(skillDir);
      const relative = path.relative(directory, target);
      if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) continue;
      // An upgrade can remove the old executable before it cleans up the link.
      if (localFile(directory, target) || !fs.lstatSync(target, { throwIfNoEntry: false })) fs.unlinkSync(link);
    } catch { /* Missing or inaccessible link. */ }
  }
}

export function ownedBinLinks(root, skillDir, binEntries) {
  const binDir = path.join(root, 'bin');
  const owned = [];
  for (const [name, link] of Object.entries(binEntries ?? {})) {
    if (!validName(name) || link !== path.join(binDir, name) ||
        !fs.lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) continue;
    const target = fs.readlinkSync(link);
    const resolved = path.resolve(binDir, target);
    if (resolved.startsWith(skillDir + path.sep) && localFile(skillDir, resolved)) owned.push({ name, target });
  }
  return owned;
}

export function applyBinLinkChanges(root, skillDir, links, restore = false) {
  const binDir = path.join(root, 'bin');
  for (const { name, target } of links) {
    if (!validName(name) || typeof target !== 'string' ||
        !path.resolve(binDir, target).startsWith(skillDir + path.sep)) {
      throw new Error('Invalid component command link in transaction');
    }
    const link = path.join(binDir, name);
    const info = fs.lstatSync(link, { throwIfNoEntry: false });
    if (restore) {
      if (!info) fs.symlinkSync(target, link);
    } else if (info?.isSymbolicLink() && fs.readlinkSync(link) === target) {
      fs.unlinkSync(link);
    }
  }
}
