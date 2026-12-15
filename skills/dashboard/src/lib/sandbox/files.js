import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { launchProjection, rpcDeniedGrant, validIdentifier, validateProfile } from '../../../public/js/wb/sandbox-profile.js';

// Files under ~/zylos/sandbox that the control plane reads. Dashboard writes only component profiles; run records
// belong to Core's runner, while denied requests and network errors belong to sandbox-gateway.

export const sandboxPaths = zylosDir => {
  const root = path.join(zylosDir, 'sandbox');
  return {
    root,
    profiles: path.join(root, 'profiles', 'components'),
    run: path.join(root, 'run'),
    denied: path.join(root, 'denied.json'),
    networkErrors: path.join(root, 'network-errors.json'),
    adminSocket: path.join(root, 'admin.sock'),
  };
};

const profileFile = (zylosDir, name) => {
  if (!validIdentifier(name)) throw Object.assign(new Error('invalid component name'), { code: 'invalid_name' });
  return path.join(sandboxPaths(zylosDir).profiles, `${name}.json`);
};

/** The saved profile, or null when the component has none. A file that is present but invalid throws. */
export function readProfile(zylosDir, name) {
  let text;
  try { text = fs.readFileSync(profileFile(zylosDir, name), 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  return validateProfile(JSON.parse(text), { name });
}

// Create a missing private directory; an existing one must be a real directory owned by this user.
function privateDirectory(directory) {
  try { fs.mkdirSync(directory, { mode: 0o700 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || (typeof process.getuid === 'function' && stat.uid !== process.getuid())) {
    throw Object.assign(new Error(`Not an owner directory: ${directory}`), { code: 'unsafe_directory' });
  }
}

/** Write a validated profile atomically: a private temporary file in the same directory, fsync, then rename. */
export function writeProfile(zylosDir, profile) {
  const file = profileFile(zylosDir, profile.name);
  const { root } = sandboxPaths(zylosDir);
  for (const directory of [root, path.join(root, 'profiles'), path.dirname(file)]) privateDirectory(directory);
  const temporary = `${file}.${randomUUID()}.tmp`;
  const fd = fs.openSync(temporary, 'wx', 0o600);
  try {
    fs.writeSync(fd, `${JSON.stringify(profile, null, 2)}\n`);
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  try { fs.renameSync(temporary, file); }
  finally {
    try {
      fs.unlinkSync(temporary);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
}

// Core's hash encoding (cli/lib/sandbox/profile.js hashComponentProfile): sorted keys, JSON scalars, sha256.
function encode(value) {
  if (Array.isArray(value)) return `[${value.map(encode).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${encode(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}
export const launchHash = profile => createHash('sha256').update(encode(launchProjection(profile))).digest('hex');

const RUN_STATES = new Set(['admitted', 'running', 'failed']);
const pid = value => Number.isSafeInteger(value) && value > 0;

/** Run records of one component, newest first. Records that cannot be read or do not fit the contract are skipped. */
export function readRuns(zylosDir, name) {
  const directory = sandboxPaths(zylosDir).run;
  let files;
  try { files = fs.readdirSync(directory).filter(file => file.endsWith('.json')); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  const runs = [];
  for (const file of files) {
    let record;
    try { record = JSON.parse(fs.readFileSync(path.join(directory, file), 'utf8')); } catch { continue; }
    if (!record || typeof record !== 'object' || record.kind !== 'component' || record.target !== `component:${name}` ||
        !RUN_STATES.has(record.state) || `${record.id}.json` !== file) continue;
    runs.push(record);
  }
  return runs.sort((a, b) => String(b.startedAt ?? '').localeCompare(String(a.startedAt ?? '')));
}

export function readBootId() {
  try { return fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(); } catch { return null; }
}

/** The start time (field 22) of a process, or null when it is gone or unreadable. */
export function processStartTime(processId) {
  if (!pid(processId)) return null;
  try {
    const text = fs.readFileSync(`/proc/${processId}/stat`, 'utf8');
    const fields = text.slice(text.lastIndexOf(') ') + 2).trim().split(/\s+/);
    return ['Z', 'X'].includes(fields[0]) ? null : (fields[19] ?? null);
  } catch { return null; }
}

/** Whether a run record's runner is still the same live process from this boot. */
export function runIsLive(record, { bootId = readBootId(), startTime = processStartTime } = {}) {
  if (!bootId || record.bootId !== bootId || !pid(record.runnerPid)) return false;
  return startTime(record.runnerPid) === String(record.runnerPidStartTime);
}

const DENIED_FIELDS = ['id', 'source', 'action', 'target', 'reasonCode', 'grantable', 'firstSeen', 'lastSeen', 'count'];

/** The gateway's deduplicated refusals. Older RPC rows may predate their Dashboard grant. */
export function readDenied(zylosDir) {
  let text;
  try { text = fs.readFileSync(sandboxPaths(zylosDir).denied, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  const value = JSON.parse(text);
  if (!value || value.schemaVersion !== 1 || !Array.isArray(value.entries)) throw new Error('denied.json does not match schema 1');
  return value.entries
    .filter(entry => entry && typeof entry.id === 'string' && typeof entry.source === 'string' &&
      typeof entry.action === 'string' && typeof entry.target === 'string')
    .map(entry => ({
      ...Object.fromEntries(DENIED_FIELDS.map(key => [key, entry[key] ?? null])),
      grantable: entry.reasonCode === 'RPC_NOT_ALLOWED' ? rpcDeniedGrant(entry) !== null : entry.grantable === true,
      count: Number.isSafeInteger(entry.count) && entry.count > 0 ? entry.count : 1,
    }))
    .sort((a, b) => String(b.lastSeen ?? '').localeCompare(String(a.lastSeen ?? '')));
}

/** Read the gateway's versioned DNS diagnostics without changing the store. */
export async function readNetworkErrors(zylosDir) {
  try {
    const { schemaVersion, entries } = JSON.parse(await fs.promises.readFile(sandboxPaths(zylosDir).networkErrors, 'utf8'));
    if (schemaVersion !== 1 || !Array.isArray(entries)) return [];
    const items = new Map();
    for (const entry of entries) {
      const { id, source, action, target, errorCode, count, firstSeen, lastSeen } = entry;
      const component = typeof source === 'string' && source.startsWith('component:') ? source.slice(10) : '';
      if (!validIdentifier(component) || action !== 'network.connect' ||
          typeof id !== 'string' || !/^[a-f0-9]{16}$/.test(id) || items.has(id) ||
          typeof target !== 'string' || !target ||
          typeof errorCode !== 'string' || !/^[A-Z][A-Z0-9_]{0,31}$/.test(errorCode) ||
          !Number.isSafeInteger(count) || count < 1 ||
          typeof firstSeen !== 'string' || !Number.isFinite(Date.parse(firstSeen)) ||
          typeof lastSeen !== 'string' || !Number.isFinite(Date.parse(lastSeen))) return [];
      items.set(id, { id, component, domain: target, errorCode, count, firstSeen, lastSeen });
    }
    return [...items.values()];
  } catch {
    return [];
  }
}
