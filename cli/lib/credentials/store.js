import fs from 'node:fs';
import path from 'node:path';
import { randomInt } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { removeOwnedTree } from '../../../skills/comm-bridge/scripts/remove-owned-tree.js';
import { ZYLOS_DIR } from '../config.js';
import { configLockArgs, detectConfigLockCapability } from '../config-lock.js';

const ID = /^[a-z0-9]{12}$/;
const ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';
const LOCK_WAIT_MS = 5000;

export function credentialStoreRoot(root = ZYLOS_DIR) {
  return path.join(root, '.zylos', 'credentials');
}

export function removeStoreEntry(root, entry) {
  const directory = fs.realpathSync(credentialStoreRoot(root));
  return removeOwnedTree(directory, path.join(directory, path.basename(entry)));
}

export function credentialDirectory(root, id) {
  if (typeof id !== 'string' || !ID.test(id)) {
    throw Object.assign(new Error('Invalid credential ID'), { code: 'INVALID_ARGUMENT' });
  }
  return path.join(credentialStoreRoot(root), id);
}

export function newCredentialId(root) {
  let id;
  do {
    id = Array.from({ length: 12 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
  } while (fs.existsSync(credentialDirectory(root, id)));
  return id;
}

export function credentialUnavailable(reason) {
  return Object.assign(new Error('Credential unavailable: ' + reason), { code: 'CREDENTIAL_UNAVAILABLE', reason });
}

function acquireCredentialLock(root, waitMs) {
  const capability = detectConfigLockCapability();
  if (!capability) throw credentialUnavailable('lock unavailable');
  const directory = credentialStoreRoot(root);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const fd = fs.openSync(path.join(directory, '.lock'), fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW, 0o600);
  try {
    // The helper and parent share the open file description. The parent
    // keeps the lock until it closes its descriptor.
    if (!fs.fstatSync(fd).isFile()) throw credentialUnavailable('lock unavailable');
    const args = capability.backend === 'linux-flock'
      ? ['--exclusive', '--conflict-exit-code', '75', '--timeout', String(waitMs / 1000), '3']
      : configLockArgs(capability, waitMs, [process.execPath, '-e', '']);
    const result = spawnSync(capability.executable, args, { stdio: ['ignore', 'ignore', 'ignore', fd] });
    if (result.status === 75) {
      fs.closeSync(fd);
      return null;
    }
    if (result.status !== 0) throw credentialUnavailable('lock unavailable');
    return fd;
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

export async function withCredentialLock(root, operation, { waitMs = LOCK_WAIT_MS, signal } = {}) {
  signal?.throwIfAborted();
  const deadline = performance.now() + waitMs;
  let fd = acquireCredentialLock(root, 0);
  while (fd === null) {
    if (performance.now() >= deadline) throw credentialUnavailable('lock busy');
    await delay(25, undefined, { signal });
    fd = acquireCredentialLock(root, 0);
  }
  try {
    return await operation();
  } finally {
    fs.closeSync(fd);
  }
}

function recoverBackup(root, dir) {
  const backup = dir + '.bak';
  if (!fs.existsSync(backup)) return;
  if (fs.existsSync(dir)) removeStoreEntry(root, backup);
  else fs.renameSync(backup, dir);
}

export function commitReplace(root, id, temporaryDirectory) {
  const directory = credentialDirectory(root, id);
  const backup = directory + '.bak';
  fs.renameSync(directory, backup);
  try {
    fs.renameSync(temporaryDirectory, directory);
  } catch (error) {
    fs.renameSync(backup, directory);
    throw error;
  }
  return backup;
}

export function cleanupStaleCredentials(root, now = Date.now()) {
  const directory = credentialStoreRoot(root);
  for (const name of fs.readdirSync(directory)) {
    if (/^[a-z0-9]{12}\.bak$/.test(name)) {
      recoverBackup(root, path.join(directory, name.slice(0, -4)));
    } else if (/^\.(?:tmp|del)-[a-z0-9]{12}-[a-zA-Z0-9]+$/.test(name)) {
      removeStoreEntry(root, name);
    } else {
      const login = /^\.login-(\d+)-[a-f0-9]{8}$/.exec(name);
      if (login && Number(login[1]) <= now) removeStoreEntry(root, name);
    }
  }
}

export function isCredentialAddress(value) {
  if (typeof value !== 'string' || /[\x00-\x20\x7f]/.test(value)) return false;
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.hash;
  } catch {
    return false;
  }
}

function parseMeta(raw, id) {
  const meta = JSON.parse(raw);
  if (meta?.v !== 1 || meta.id !== id || typeof meta.runtime !== 'string' ||
      typeof meta.kind !== 'string' || typeof meta.rev !== 'string' || !/^[a-f0-9]{16}$/.test(meta.rev) ||
      !(meta.baseUrl === null || isCredentialAddress(meta.baseUrl))) {
    throw credentialUnavailable('corrupt');
  }
  return Object.freeze(meta);
}

export function readCredentialMeta(root, id) {
  const dir = credentialDirectory(root, id);
  try {
    return parseMeta(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'), id);
  } catch (error) {
    if (error.code === 'ENOENT') {
      if (fs.existsSync(dir + '.bak')) throw credentialUnavailable('replace in progress');
      throw Object.assign(new Error('Credential not found'), { code: 'CREDENTIAL_NOT_FOUND' });
    }
    throw credentialUnavailable('corrupt');
  }
}

/** Read public version metadata without loading secrets or sampling usage. */
export function readCredentialVersions(runtime, { root = ZYLOS_DIR } = {}) {
  const versions = new Map();
  let ids;
  try { ids = fs.readdirSync(credentialStoreRoot(root)); }
  catch { return versions; }
  for (const id of ids) {
    if (!ID.test(id)) continue;
    try {
      const meta = readCredentialMeta(root, id);
      if (meta.runtime !== runtime) continue;
      const updatedAt = typeof meta.updatedAt === 'string' ? Date.parse(meta.updatedAt) : meta.updatedAt;
      if (!Number.isFinite(updatedAt) || updatedAt < 0) continue;
      versions.set(id, { updatedAt, rev: meta.rev });
    } catch { /* An unreadable credential cannot supply eligible quota samples. */ }
  }
  return versions;
}

export function loadCredential(runtime, id, { root = ZYLOS_DIR, adapter } = {}) {
  if (id === 'builtin') return Object.freeze({ id, runtime, builtin: true });
  const dir = credentialDirectory(root, id);
  if (!adapter) throw credentialUnavailable('unsupported');
  if (!fs.existsSync(dir)) {
    if (!fs.existsSync(dir + '.bak')) throw credentialUnavailable('missing');
    const fd = acquireCredentialLock(root, 0);
    if (fd === null) throw credentialUnavailable('replace in progress');
    try { recoverBackup(root, dir); }
    finally { fs.closeSync(fd); }
  }

  const metaFile = path.join(dir, 'meta.json');
  let missingSecretRevision, stableMissingSecret = false;
  for (let attempt = 0; attempt < 2; attempt++) {
    let raw;
    let secret;
    try {
      raw = fs.readFileSync(metaFile, 'utf8');
      try { secret = parseMeta(raw, id).kind === 'login' || typeof adapter.store === 'function' ? null : fs.readFileSync(path.join(dir, 'secret'), 'utf8'); }
      catch (error) {
        if (error.code !== 'ENOENT') throw error;
        if (raw === fs.readFileSync(metaFile, 'utf8')) {
          if (missingSecretRevision === raw) { stableMissingSecret = true; break; }
          missingSecretRevision = raw;
        }
        continue;
      }
      if (raw !== fs.readFileSync(metaFile, 'utf8')) continue;
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw credentialUnavailable('corrupt');
    }
    let meta;
    try {
      meta = parseMeta(raw, id);
    } catch {
      throw credentialUnavailable('corrupt');
    }
    if (meta.runtime !== runtime || !Object.hasOwn(adapter.kinds, meta.kind) || secret === '') {
      throw credentialUnavailable('corrupt');
    }
    return Object.freeze({ id, runtime, kind: meta.kind, baseUrl: meta.baseUrl, dir, meta, secret, builtin: false });
  }
  throw credentialUnavailable(stableMissingSecret ? 'missing' : 'changed');
}
