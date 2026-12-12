import fs from 'node:fs';
import path from 'node:path';

// Resolve the configured root once and check only named installation paths.
export function installationModes(root, { fix = false, uid = process.getuid?.() } = {}) {
  if (uid === undefined) return [];
  try {
    root = fs.realpathSync(root);
  } catch (error) {
    return [{ file: root, error: error.code || error.message }];
  }
  const results = [];
  function check(file, directory, target) {
    let fd;
    try {
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!stat) return;
      if (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) {
        throw new Error('Expected an unlinked installation path');
      }
      if (!(stat.mode & 0o077)) return;
      if (fix && stat.uid === uid) {
        fd = fs.openSync(file, fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK | fs.constants.O_RDONLY);
        const current = fs.fstatSync(fd);
        if (stat.dev !== current.dev || stat.ino !== current.ino || current.uid !== uid) {
          throw new Error('Installation path changed');
        }
        fs.fchmodSync(fd, current.mode & 0o7700);
        if (!(fs.fstatSync(fd).mode & 0o077)) return;
      }
      results.push({ file, mode: (stat.mode & 0o777).toString(8), target: target.toString(8) });
    } catch (error) {
      results.push({ file, error: error.code || error.message });
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }
  check(root, true, 0o700);
  if (results[0]?.error) return results;
  if (fix) check(path.join(root, '.env'), false, 0o600);
  const db = path.join(root, 'components', 'dashboard', 'dashboard.db');
  try {
    for (const dir of [path.dirname(path.dirname(db)), path.dirname(db)]) {
      const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
      if (!stat) return results;
      if (!stat.isDirectory()) throw new Error('Expected a directory');
    }
    check(db, false, 0o600);
  } catch (error) {
    results.push({ file: db, error: error.code || error.message });
  }
  return results;
}
