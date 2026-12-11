import fs from 'node:fs';
import path from 'node:path';

/** Resolve a path through symlinks and return it only when it lies inside one of the allowed roots. */
export function resolveAllowedPathSync(targetPath, allowlistRoots) {
  let realTarget;
  try {
    realTarget = fs.realpathSync(targetPath);
  } catch {
    return null;
  }

  for (const root of allowlistRoots) {
    let realRoot;
    try {
      realRoot = fs.realpathSync(root);
    } catch {
      continue;
    }
    if (realTarget === realRoot || realTarget.startsWith(realRoot + path.sep)) {
      return realTarget;
    }
  }
  return null;
}

/**
 * Open a regular file inside the allowed roots without following a final
 * symlink, then prove the opened descriptor still resolves inside them.
 * Failures carry `reason`: `outside` (not inside a root or missing),
 * `not_file`, `moved` (the opened file is no longer the allowed path) or
 * `unreadable` (open, stat or proof failed). The caller closes `handle`.
 */
export async function openAllowedFile(sourcePath, roots) {
  const refuse = (reason, cause) => Object.assign(new Error(`File source refused: ${reason}`), { reason, cause });
  const resolved = resolveAllowedPathSync(sourcePath, roots);
  if (!resolved) throw refuse('outside');
  let handle;
  try {
    handle = await fs.promises.open(resolved, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = await handle.stat();
    if (!stat.isFile()) throw refuse('not_file');
    let openedPath = resolved;
    if (process.platform === 'linux') {
      openedPath = await fs.promises.realpath(`/proc/self/fd/${handle.fd}`);
      if (resolveAllowedPathSync(openedPath, roots) !== openedPath) throw refuse('moved');
    } else {
      // Platforms without procfs must still prove that the allowed path
      // resolves to the same file opened above after traversing its parents.
      const current = resolveAllowedPathSync(resolved, roots);
      const currentStat = current && await fs.promises.stat(current);
      if (!currentStat || currentStat.dev !== stat.dev || currentStat.ino !== stat.ino) throw refuse('moved');
    }
    return { handle, stat, path: openedPath };
  } catch (error) {
    await handle?.close().catch(() => {});
    if (error.reason) throw error;
    throw refuse('unreadable', error);
  }
}
