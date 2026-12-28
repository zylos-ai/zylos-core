import fs from 'node:fs';
import path from 'node:path';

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

export function makeBinExecutable(target) {
  if (!(fs.statSync(target).mode & 0o100)) fs.chmodSync(target, 0o755);
}
