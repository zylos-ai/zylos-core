import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { ZYLOS_DIR } from '../config.js';
import { readConfigStrict } from '../config-store.js';
import { writePrivateFile } from '../private-file.js';
import { DEFAULT_RUNTIME, SUPPORTED_RUNTIMES, getRuntime } from '../runtime/index.js';
import { resolveCredentialId } from './resolve.js';
import {
  cleanupStaleCredentials, credentialDirectory, credentialStoreRoot, newCredentialId, readCredentialMeta, withCredentialLock,
} from './store.js';

const VERIFY_REASONS = new Set(['unauthorized', 'forbidden', 'rate_limited', 'server_error', 'network', 'timeout', 'bad_response', 'unavailable']);
const NETWORK_ERRORS = new Set(['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT']);

function fail(code, message, fields = {}) {
  return { ok: false, error: { code, message, ...fields } };
}

function invalid(message) {
  return fail('INVALID_ARGUMENT', message);
}

function success(data) {
  return { ok: true, data };
}

function configuredDefaults(root) {
  const config = readConfigStrict(path.join(root, '.zylos', 'config.json'));
  if (config.state === 'error') throw new Error('Cannot read instance configuration');
  return config.config?.default_credentials ?? {};
}

function validAddress(value) {
  if (typeof value !== 'string' || /[\x00-\x20\x7f]/.test(value)) return false;
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.hash;
  } catch {
    return false;
  }
}

function savedMetadata(root) {
  let entries;
  try {
    entries = fs.readdirSync(credentialStoreRoot(root), { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  return entries
    .filter(entry => entry.isDirectory() && /^[a-z0-9]{12}$/.test(entry.name))
    .map(entry => readCredentialMeta(root, entry.name));
}

async function verifyMaterial(adapter, cred) {
  try {
    const result = await adapter.verify(cred);
    if (result.ok === true) return null;
    return fail('CREDENTIAL_VERIFY_FAILED', 'Credential verification failed', {
      baseHost: cred.baseUrl ? new URL(cred.baseUrl).origin : null,
      reason: VERIFY_REASONS.has(result.reason) ? result.reason : 'unspecified',
      ...(result.uncertain === true && { uncertain: true }),
    });
  } catch (error) {
    let reason = 'verify_error';
    if (NETWORK_ERRORS.has(error?.code)) reason = 'network';
    else if (['AbortError', 'TimeoutError'].includes(error?.name)) reason = 'timeout';
    return fail('CREDENTIAL_VERIFY_FAILED', 'Credential verification failed', {
      baseHost: cred.baseUrl ? new URL(cred.baseUrl).origin : null, reason,
    });
  }
}

function safeStoreError(error) {
  if (error?.code === 'CREDENTIAL_NOT_FOUND') return fail(error.code, 'Credential not found');
  if (error?.code === 'CREDENTIAL_UNAVAILABLE') return fail(error.code, 'Credential storage unavailable');
  if (error?.code === 'INVALID_ARGUMENT') return invalid('Invalid credential argument');
  return fail('CREDENTIAL_UNAVAILABLE', 'Credential operation failed');
}

async function getDatabase() {
  return (await import('../../../skills/comm-bridge/scripts/c4-db.js')).getDb();
}

async function writeVerifiedDirectory(root, adapter, meta, secret, commit) {
  const dir = fs.mkdtempSync(path.join(credentialStoreRoot(root), '.tmp-' + meta.id + '-'));
  try {
    if (typeof adapter.store === 'function') {
      await adapter.store(dir, { kind: meta.kind, secret, baseUrl: meta.baseUrl });
    } else {
      writePrivateFile(path.join(dir, 'secret'), secret);
    }
    writePrivateFile(path.join(dir, 'meta.json'), JSON.stringify(meta) + '\n');
    const cred = { ...meta, dir, meta, secret, builtin: false };
    const rejected = await verifyMaterial(adapter, cred);
    if (rejected) return rejected;
    commit(dir);
    return success({ id: meta.id });
  } finally {
    fs.rmSync(dir, { force: true, recursive: true });
  }
}

export async function describeEngines() {
  const descriptions = {};
  for (const runtime of SUPPORTED_RUNTIMES) {
    const { credentials } = await getRuntime(runtime);
    if (credentials?.kinds) descriptions[runtime] = { kinds: Object.values(credentials.kinds).map(kind => ({ ...kind })) };
  }
  return success(descriptions);
}

export async function addCredential({ runtime, name, kind, secret, baseUrl = null }, { root = ZYLOS_DIR } = {}) {
  if (!SUPPORTED_RUNTIMES.includes(runtime)) return invalid('Unsupported runtime');
  if (typeof name !== 'string' || !name.trim()) return invalid('Credential name is required');
  if (typeof secret !== 'string' || !secret.trim() || /[\x00-\x1f\x7f]/.test(secret)) {
    return invalid('A key or token without control characters is required');
  }
  try {
    const { credentials } = await getRuntime(runtime);
    const type = Object.hasOwn(credentials.kinds, kind) ? credentials.kinds[kind] : null;
    if (!type || type.input !== 'secret') return invalid('Unsupported credential kind');
    if (baseUrl === null ? type.baseUrl === 'required' : type.baseUrl === 'none' || !validAddress(baseUrl)) {
      return invalid('Invalid address for this credential kind');
    }
    return await withCredentialLock(root, () => {
      cleanupStaleCredentials(root);
      if (savedMetadata(root).some(meta => meta.runtime === runtime && meta.name === name.trim())) {
        return fail('CREDENTIAL_NAME_TAKEN', 'A credential with that name already exists for this runtime');
      }
      const id = newCredentialId(root);
      const createdAt = new Date().toISOString();
      const meta = { v: 1, id, runtime, name: name.trim(), kind, baseUrl, account: null,
        last4: secret.length < 20 ? null : secret.slice(-4), rev: randomBytes(8).toString('hex'), createdAt, updatedAt: createdAt };
      return writeVerifiedDirectory(root, credentials, meta, secret, dir => fs.renameSync(dir, credentialDirectory(root, id)));
    });
  } catch (error) {
    return safeStoreError(error);
  }
}

export async function listCredentials({ runtime } = {}, {
  root = ZYLOS_DIR, database = getDatabase, readHealth = () => ({ state: 'unknown' }),
} = {}) {
  if (runtime !== undefined && !SUPPORTED_RUNTIMES.includes(runtime)) return invalid('Unsupported runtime');
  try {
    const db = await database();
    const defaults = configuredDefaults(root);
    const overrides = db.prepare('SELECT session_group AS sessionGroup, runtime, credential_id AS credentialId FROM group_credential_overrides').all();
    const groups = db.prepare(`SELECT session_group AS sessionGroup FROM group_heads
      UNION SELECT session_group FROM group_runtime_overrides
      UNION SELECT session_group FROM group_model_overrides
      UNION SELECT session_group FROM group_credential_overrides`).all().map(row => row.sessionGroup);
    groups.push('origin');
    const config = readConfigStrict(path.join(root, '.zylos', 'config.json'));
    const runtimes = db.prepare('SELECT session_group AS sessionGroup, runtime FROM group_runtime_overrides').all();
    const runtimeByGroup = new Map(runtimes.map(row => [row.sessionGroup, row.runtime]));
    const saved = savedMetadata(root);
    const listed = [];
    for (const engine of runtime ? [runtime] : SUPPORTED_RUNTIMES) {
      const runtimeGroups = new Set(groups.filter(group => (runtimeByGroup.get(group) ?? config.config?.runtime ?? DEFAULT_RUNTIME) === engine));
      const items = [{ id: 'builtin', name: 'Built-in', kind: 'builtin', baseUrl: null, last4: null }, ...saved.filter(meta => meta.runtime === engine)];
      for (const { id, name, kind, baseUrl, last4 } of items) {
        let count = 0;
        for (const group of runtimeGroups) {
          if (resolveCredentialId({ overrides, defaults, runtime: engine, group }).id === id) count++;
        }
        listed.push({ id, runtime: engine, name, kind, baseHost: baseUrl ? new URL(baseUrl).origin : null,
          last4, builtin: id === 'builtin', isDefault: id === (defaults[engine] ?? 'builtin'),
          health: readHealth(engine, id), quota: null, users: { count } });
      }
    }
    return success(listed);
  } catch (error) {
    return safeStoreError(error);
  }
}

export async function removeCredential({ id, runtime }, { root = ZYLOS_DIR, database = getDatabase } = {}) {
  if (id === 'builtin') return invalid('The builtin credential cannot be removed');
  if (runtime !== undefined && !SUPPORTED_RUNTIMES.includes(runtime)) return invalid('Unsupported runtime');
  try {
    return await withCredentialLock(root, async () => {
      cleanupStaleCredentials(root);
      const meta = readCredentialMeta(root, id);
      if (runtime !== undefined && runtime !== meta.runtime) {
        return fail('CREDENTIAL_RUNTIME_MISMATCH', 'Credential belongs to a different runtime');
      }
      const db = await database();
      const dir = credentialDirectory(root, id);
      const tomb = path.join(credentialStoreRoot(root), '.del-' + id + '-' + randomBytes(8).toString('hex'));
      const result = db.transaction(() => {
        const references = db.prepare('SELECT DISTINCT session_group FROM group_credential_overrides WHERE credential_id=? ORDER BY session_group')
          .pluck().all(id);
        const isDefault = configuredDefaults(root)[meta.runtime] === id;
        if (references.length || isDefault) return fail('IN_USE', 'Credential is in use', { references, isDefault });
        fs.renameSync(dir, tomb);
        return null;
      }).immediate();
      if (result) return result;
      fs.rmSync(tomb, { recursive: true });
      return success({});
    });
  } catch (error) {
    return safeStoreError(error);
  }
}
