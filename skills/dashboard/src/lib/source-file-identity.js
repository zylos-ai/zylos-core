import fs from 'node:fs';

/** Recheck at the database writer boundary, after any asynchronous source work. */
export function sameSourceFile(file, identity, requireUnchanged = false) {
  try {
    const current = fs.statSync(file);
    return current.isFile() && current.dev === identity.dev && current.ino === identity.ino &&
      (!requireUnchanged || (current.size === identity.size && current.mtimeMs === identity.mtimeMs && current.ctimeMs === identity.ctimeMs));
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
    throw error;
  }
}
