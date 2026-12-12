import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = process.env.ZYLOS_DIR || path.join(os.homedir(), 'zylos');
const names = ['pm2', 'tmux', 'git', 'npm', 'ps'];
export const toolKeys = names.map(name => 'tool_path_' + name);

export function validateToolPath(key, value, uid = process.getuid()) {
  try {
    if (typeof value !== 'string' || !path.isAbsolute(value)) throw new Error('expected absolute path');
    const file = fs.realpathSync(value);
    const stat = fs.statSync(file);
    if (!stat.isFile()) throw new Error('expected regular file');
    if (stat.uid !== 0 && stat.uid !== uid) throw new Error('invalid owner');
    if (stat.mode & 0o022) throw new Error('group or other writable');
    fs.accessSync(file, fs.constants.X_OK);
    return value;
  } catch (cause) {
    throw Object.assign(new Error(key + ': ' + cause.message, { cause }), { code: 'CONFIG_VALUE_INVALID' });
  }
}

function searchPath(name) {
  const excluded = new Set();
  for (const dir of ['bin', '.claude/skills', 'components']) {
    const location = path.join(root, dir);
    excluded.add(location);
    if (fs.existsSync(location)) excluded.add(fs.realpathSync(location));
  }
  const blocked = file => [...excluded].some(dir => file === dir || file.startsWith(dir + path.sep));
  const dirs = (process.env.PATH ?? '').split(path.delimiter).filter(path.isAbsolute);
  for (const dir of dirs) {
    try {
      if (blocked(path.resolve(dir))) continue;
      const parent = fs.realpathSync(dir);
      if (blocked(parent)) continue;
      const file = fs.realpathSync(path.join(parent, name));
      if (blocked(file) || !fs.statSync(file).isFile()) continue;
      fs.accessSync(file, fs.constants.X_OK);
      return path.join(dir, name);
    } catch { /* next PATH entry */ }
  }
  return null;
}

function loadPaths() {
  let config = {};
  try {
    config = JSON.parse(fs.readFileSync(path.join(root, '.zylos/config.json'), 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') {
      const failure = Object.assign(new Error('Cannot read Core configuration', { cause: error }), { code: 'CONFIG_UNREADABLE' });
      return new Map(names.map(name => [name, failure]));
    }
  }
  const paths = new Map();
  for (const name of names) {
    const key = 'tool_path_' + name;
    if (Object.hasOwn(config, key)) {
      try {
        paths.set(name, validateToolPath(key, config[key]));
      } catch (error) {
        // Keep config unset usable even when a configured file disappears.
        paths.set(name, error);
      }
      continue;
    }
    const file = searchPath(name);
    if (file) paths.set(name, file);
  }
  return paths;
}

const paths = loadPaths();

export function optionalToolPath(name) {
  const cached = paths.get(name);
  if (cached instanceof Error) throw cached;
  if (cached) return cached;
  if (!names.includes(name)) return null;

  // Init can install a missing helper while this process is running.
  const file = searchPath(name);
  if (file) paths.set(name, file);
  return file;
}

export function toolPath(name) {
  const file = optionalToolPath(name);
  if (!file) throw Object.assign(new Error(name + ' not found on supported PATH'), { code: 'ENOENT' });
  return file;
}

export function shellTool(name) {
  return "'" + toolPath(name).replaceAll("'", "'\\''") + "'";
}
