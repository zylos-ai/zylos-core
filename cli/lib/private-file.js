/**
 * Helpers for files that may contain credentials.
 */
import fs from 'node:fs';

export const PRIVATE_FILE_MODE = 0o600;

export function writePrivateFile(file, content, { flag = 'w' } = {}) {
  const append = flag === 'a';
  const openFlags = fs.constants.O_WRONLY
    | fs.constants.O_CREAT
    | (append ? fs.constants.O_APPEND : 0);
const fd = fs.openSync(file, openFlags, PRIVATE_FILE_MODE);

try {
  // Restrict permissions before writing or truncating any content.
  try {
    fs.fchmodSync(fd, PRIVATE_FILE_MODE);
  } catch {
    // Best effort on platforms without POSIX permission support.
  }

  if (!append) {
    fs.ftruncateSync(fd, 0);
  }

    fs.writeFileSync(fd, content);
  } finally {
    fs.closeSync(fd);
  }
}

export function copyPrivateFile(source, target) {
  writePrivateFile(target, fs.readFileSync(source));
}
