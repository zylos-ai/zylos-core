/**
 * Filesystem utilities — pure Node.js replacements for rsync.
 * No external tool dependencies (rsync, cp, etc.).
 */

import fs from 'node:fs';
import { removeOwnedTree } from '../../skills/comm-bridge/scripts/remove-owned-tree.js';
import path from 'node:path';
import os from 'node:os';

export function isLocalPathSpecifier(value) {
  if (/^[a-zA-Z][a-zA-Z\d+.-]*:\/\//.test(value)) return false;
  return path.isAbsolute(value)
    || value === '.'
    || value === '..'
    || value.startsWith(`.${path.sep}`)
    || value.startsWith(`..${path.sep}`)
    || value.startsWith('./')
    || value.startsWith('../')
    || value.startsWith('~/')
    || /\.(?:tar\.gz|tgz)$/i.test(value);
}

function getWritableTmpBase(prefix = 'zylos-copy-probe-') {
  let base = os.tmpdir();
  try {
    const probe = fs.mkdtempSync(path.join(fs.realpathSync(base), prefix));
    removeOwnedTree(path.dirname(probe), probe);
  } catch {
    // System tmp unavailable — fallback to ~/tmp
    base = path.join(os.homedir(), 'tmp');
    fs.mkdirSync(base, { recursive: true });
  }
  return fs.realpathSync(base);
}

/**
 * Check if a relative path should be excluded.
 * Matches top-level directory names (e.g., 'node_modules', '.git').
 *
 * @param {string} relativePath - Path relative to the copy root
 * @param {string[]} excludes - Top-level directory/file names to skip
 * @returns {boolean}
 */
function isExcluded(relativePath, excludes) {
  if (!relativePath || !excludes.length) return false;
  const topLevel = relativePath.split(path.sep)[0];
  return excludes.some(e => e.replace(/\/+$/, '') === topLevel);
}

/**
 * Copy entries from src to dest using fs.cpSync with exclusion filter.
 * src and dest must not overlap (fs.cpSync rejects copying into a subdirectory of self).
 */
function cpSyncFiltered(src, dest, excludes) {
  fs.cpSync(src, dest, {
    recursive: true,
    force: true,
    verbatimSymlinks: true,
    filter: (source) => {
      const rel = path.relative(src, source);
      if (!rel) return true; // root directory itself
      return !isExcluded(rel, excludes);
    },
  });
}

/**
 * Copy a directory tree, optionally excluding certain top-level entries.
 * Equivalent to: rsync -a --exclude=... src/ dest/
 *
 * Handles the case where dest is inside src (e.g., backing up a skill dir
 * into skillDir/.backup/timestamp/) by copying via a temp directory.
 *
 * @param {string} src - Source directory
 * @param {string} dest - Destination directory
 * @param {object} [opts]
 * @param {string[]} [opts.excludes=[]] - Top-level names to exclude
 */
export function copyTree(src, dest, { excludes = [] } = {}) {
  const resolvedSrc = fs.realpathSync(src);
  const resolvedDest = path.resolve(dest);
  fs.mkdirSync(path.dirname(resolvedDest), { recursive: true });
  const resolvedDestParent = fs.realpathSync(path.dirname(resolvedDest));
  const resolvedDestForCompare = path.join(resolvedDestParent, path.basename(resolvedDest));

  // Detect self-copy: dest is inside src (e.g., src/.backup/timestamp)
  if (resolvedDestForCompare.startsWith(resolvedSrc + path.sep)) {
    const tmpDest = fs.mkdtempSync(path.join(getWritableTmpBase(), 'zylos-copy-'));
    try {
      cpSyncFiltered(resolvedSrc, tmpDest, excludes);
      // Move from temp to real dest
      fs.cpSync(tmpDest, resolvedDest, { recursive: true, force: true, verbatimSymlinks: true });
    } finally {
      removeOwnedTree(path.dirname(tmpDest), tmpDest);
    }
    return;
  }

  cpSyncFiltered(resolvedSrc, resolvedDest, excludes);
}

/**
 * Sync a directory tree: copy from src to dest, removing extra files in dest.
 * Equivalent to: rsync -a --delete --exclude=... src/ dest/
 *
 * Steps:
 * 1. Check non-excluded top-level destination entries and destination access
 * 2. Remove those entries, unlinking symlinks without following them
 * 3. Copy from src (excluding specified entries)
 *
 * @param {string} src - Source directory
 * @param {string} dest - Destination directory
 * @param {object} [opts]
 * @param {string[]} [opts.excludes=[]] - Top-level names to preserve in dest and skip from src
 */
export function syncTree(src, dest, { excludes = [] } = {}) {
  fs.mkdirSync(dest, { recursive: true });
  const resolvedSrc = fs.realpathSync(src);
  const resolvedDest = fs.realpathSync(dest);
  if (resolvedSrc === resolvedDest) {
    throw new Error(`Refusing to sync identical paths: ${src} -> ${dest}`);
  }
  if (resolvedDest === path.parse(resolvedDest).root) {
    throw Object.assign(new Error('Refusing to sync into a filesystem root'), {
      code: 'OWNED_TREE_PATH_INVALID',
    });
  }

  const entries = fs.readdirSync(resolvedDest)
    .filter(entry => !isExcluded(entry, excludes))
    .map(entry => {
      const target = path.join(resolvedDest, entry);
      return { target, isLink: fs.lstatSync(target).isSymbolicLink() };
    });
  fs.accessSync(resolvedDest, fs.constants.W_OK | fs.constants.X_OK);

  for (const { target, isLink } of entries) {
    if (isLink) fs.unlinkSync(target);
    else removeOwnedTree(resolvedDest, target);
  }

  // Copy from src, skipping excluded entries
  fs.cpSync(resolvedSrc, resolvedDest, {
    recursive: true,
    force: true,
    verbatimSymlinks: true,
    filter: (source) => {
      const rel = path.relative(resolvedSrc, source);
      if (!rel) return true;
      return !isExcluded(rel, excludes);
    },
  });
}
