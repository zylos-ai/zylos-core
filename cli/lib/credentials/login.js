import fs from 'node:fs';
import path from 'node:path';
import { spawn as spawnChild } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { ZYLOS_DIR } from '../config.js';
import { getRuntime, SUPPORTED_RUNTIMES } from '../runtime/index.js';
import { UNSUPPORTED } from '../runtime/contract.js';
import { launchEnvironment } from '../runtime/session-command.js';
import { observeRuntimeGroups } from '../config-restart.js';
import { notifyAuthCompleted } from '../am-sock-client.js';
import { writePrivateFile } from '../private-file.js';
import { classifyCredentialUse, confirmation, finishCredentialChange, observeCredentialChange, savedMetadata, safeStoreError } from './api.js';
import { cleanupStaleCredentials, commitReplace, credentialDirectory, credentialStoreRoot, newCredentialId, readCredentialMeta, removeStoreEntry, withCredentialLock } from './store.js';

const START_TIMEOUT_MS = 30_000;
const FINALIZE_BUDGET_MS = 90_000;
const LOCK_WAIT_MS = 20_000;
const GRACE_MS = 120_000;
const TERMINAL_KEEP_MS = 600_000;
const OUTPUT_LIMIT = 64 * 1024;
const activeChildren = new Map();

function cleanOnExit() {
  for (const [child, { root, dir }] of activeChildren) {
    child.kill('SIGKILL');
    try { removeStoreEntry(root, dir); } catch { /* best effort during exit */ }
  }
}
function reapOnExit(child, root, dir) {
  if (activeChildren.size === 0) process.once('exit', cleanOnExit);
  activeChildren.set(child, { root, dir });
  return () => {
    activeChildren.delete(child);
    if (activeChildren.size === 0) process.removeListener('exit', cleanOnExit);
  };
}

function spawnLogin(command, args, { env, parse }, { root, dir, signal, spawnProcess }) {
  const child = spawnProcess(command, args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const untrack = reapOnExit(child, root, dir);
  let resolveLink, resolveClosed;
  const link = new Promise(resolve => { resolveLink = resolve; });
  const closed = new Promise(resolve => { resolveClosed = resolve; });
  let stopping, resolved = false;
  const handle = {
    link, closed, exited: false, code: null,
    submit(code) { child.stdin.write(code); },
    cancel() {
      if (!handle.exited && !stopping) {
        child.kill('SIGTERM');
        stopping = setTimeout(() => child.kill('SIGKILL'), 2000);
      }
      return closed;
    },
  };
  const abort = () => handle.cancel();
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  child.stdin.on('error', () => {});
  child.on('error', () => resolveLink(null));
  const output = { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
  for (const stream of Object.keys(output)) {
    child[stream].on('data', chunk => {
      if (resolved || output[stream].length >= OUTPUT_LIMIT) return;
      output[stream] = Buffer.concat([output[stream], chunk.subarray(0, OUTPUT_LIMIT - output[stream].length)]);
      let parsed;
      try { parsed = parse(output.stdout.toString('utf8'), output.stderr.toString('utf8')); }
      catch { resolveLink(null); return; }
      if (!parsed) return;
      resolved = true;
      resolveLink(parsed);
    });
  }
  child.once('close', code => {
    clearTimeout(stopping);
    signal.removeEventListener('abort', abort);
    handle.exited = true;
    handle.code = code;
    resolveLink(null);
    resolveClosed();
  });
  return { handle, untrack };
}

const messages = {
  INVALID_ARGUMENT: 'Invalid credential login argument',
  LOGIN_FAILED: 'Credential login failed',
  LOGIN_EXPIRED: 'Credential login expired',
  LOGIN_NOT_FOUND: 'Credential login not found',
  CREDENTIAL_RUNTIME_MISMATCH: 'Credential belongs to a different runtime',
  CREDENTIAL_NOT_FOUND: 'Credential not found',
  CREDENTIAL_NAME_TAKEN: 'A credential with that name already exists for this runtime',
  CREDENTIAL_VERIFY_FAILED: 'Credential verification failed',
  CREDENTIAL_UNAVAILABLE: 'Credential storage unavailable',
};
const fail = code => ({ ok: false, error: { code, message: messages[code] } });
const success = (data = {}) => ({ ok: true, data });
const failed = code => ({ state: 'failed', error: { code } });
const pending = session => session.state === 'waiting' || session.state === 'verifying';

function verificationUrl(value, origins) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && origins.includes(url.origin);
  } catch {
    return false;
  }
}

export function createLoginOperations({
  root = ZYLOS_DIR,
  runtimeFor = getRuntime,
  observe = observeRuntimeGroups,
  restart,
  readIdentity,
  notify = notifyAuthCompleted,
  now = Date.now,
  schedule = setTimeout,
  unschedule = clearTimeout,
  spawnProcess = spawnChild,
  lock = withCredentialLock,
  log = console.warn,
} = {}) {
  const sessions = new Map();

  function expireRecord(session) {
    schedule(() => sessions.delete(session.loginId), TERMINAL_KEEP_MS).unref?.();
  }

  function discard(session) {
    try { removeStoreEntry(root, session.dir); }
    catch { log({ code: 'CREDENTIAL_UNAVAILABLE', reason: 'temporary_cleanup_failed' }); }
    session.untrack?.();
  }

  async function close(session, outcome) {
    if (session.committed) return;
    if (session.closing) return session.closing;
    Object.assign(session, outcome);
    unschedule(session.expiry);
    session.closing = (async () => {
      session.abort.abort();
      if (!session.handle.exited) await session.login.cancel(session.handle);
      await session.handle.closed;
      await session.finalizing;
      if (!session.committed) discard(session);
      expireRecord(session);
    })();
    return session.closing;
  }

  async function finalize(session) {
    const { credentials, dir, replaceId, runtime, name, abort } = session;
    const deadline = now() + FINALIZE_BUDGET_MS;
    const timeout = schedule(() => abort.abort(), FINALIZE_BUDGET_MS);
    const ctx = { signal: abort.signal, env: session.env };
    const checkBudget = () => {
      if (abort.signal.aborted || now() >= deadline) throw Object.assign(new Error(), { code: 'LOGIN_EXPIRED' });
    };
    let account = null;
    let failureCode = 'LOGIN_FAILED';
    try {
      await session.login.finalize(session.handle, dir);
      checkBudget();
      failureCode = 'CREDENTIAL_VERIFY_FAILED';
      const cred = { id: replaceId, runtime, kind: 'login', baseUrl: null, dir, meta: { account }, builtin: false };
      if (typeof credentials.accountIdentity === 'function') {
        const result = await credentials.accountIdentity(cred, ctx);
        checkBudget();
        if (!result.ok) return failed(failureCode);
        cred.meta.account = account = result.account;
      }
      const result = await credentials.verify(cred, ctx);
      checkBudget();
      if (!result.ok) return failed(failureCode);
    } catch (error) {
      return failed(abort.signal.aborted || error.code === 'LOGIN_EXPIRED' ? 'LOGIN_EXPIRED' : failureCode);
    } finally {
      unschedule(timeout);
    }

    try {
      const outcome = await lock(root, () => {
        if (session.cancelRequested) return { state: 'cancelled' };
        cleanupStaleCredentials(root, now());
        if (now() >= session.dirDeadline || !fs.existsSync(dir)) return failed('LOGIN_EXPIRED');
        const previous = replaceId ? readCredentialMeta(root, replaceId) : null;
        if (previous && (previous.runtime !== runtime || previous.kind !== 'login')) return failed('CREDENTIAL_UNAVAILABLE');
        if (!previous && savedMetadata(root).some(meta => meta.name === name && meta.runtime === runtime)) {
          return failed('CREDENTIAL_NAME_TAKEN');
        }
        const id = replaceId ?? newCredentialId(root);
        const updatedAt = new Date(now()).toISOString();
        const meta = { v: 1, id, runtime, name: previous?.name ?? name, kind: 'login', baseUrl: null,
          last4: null, account, rev: randomBytes(8).toString('hex'),
          createdAt: previous?.createdAt ?? updatedAt, updatedAt };
        writePrivateFile(path.join(dir, 'meta.json'), JSON.stringify(meta) + '\n');
        if (session.cancelRequested) return { state: 'cancelled' };
        let backup;
        if (previous) backup = commitReplace(root, id, dir);
        else fs.renameSync(dir, credentialDirectory(root, id));
        session.committed = true;
        session.credentialId = id;
        session.untrack();
        if (backup) {
          try { removeStoreEntry(root, backup); }
          catch { log({ code: 'CREDENTIAL_UNAVAILABLE', reason: 'backup_cleanup_failed' }); }
        }
        return null;
      }, { waitMs: LOCK_WAIT_MS, signal: abort.signal });
      if (outcome) return outcome;
    } catch (error) {
      if (!session.committed) return failed(
        error.reason === 'lock busy' ? 'LOGIN_EXPIRED' : safeStoreError(error).error.code,
      );
    }

    if (replaceId) {
      session.restart = await finishCredentialChange(session.observeChange, restart, { preserveOutcomes: true });
      try {
        if (!await notify(runtime, { credential: replaceId })) throw new Error();
      } catch {
        log({ code: 'CREDENTIAL_UNAVAILABLE', reason: 'auth_notification_failed' });
      }
    }
    session.state = 'succeeded';
    expireRecord(session);
    return null;
  }

  function drive(session) {
    if (!pending(session)) return;
    unschedule(session.expiry);
    if (session.handle.code !== 0) {
      void close(session, failed('LOGIN_FAILED'));
      return;
    }
    session.state = 'verifying';
    session.finalizing = finalize(session);
    void session.finalizing.then(outcome => { if (outcome) return close(session, outcome); });
  }

  async function startLogin({ runtime, name, replaceId, confirmed }) {
    if (!SUPPORTED_RUNTIMES.includes(runtime)) return fail('INVALID_ARGUMENT');
    const session = { runtime, replaceId, abort: new AbortController(), state: 'waiting' };
    try {
      const adapter = await runtimeFor(runtime);
      const credentials = adapter.credentials;
      const login = credentials?.login;
      if (!login || login === UNSUPPORTED || !Object.hasOwn(credentials.kinds, 'login')) return fail('INVALID_ARGUMENT');
      Object.assign(session, { credentials, login });
      if (replaceId !== undefined) {
        if (replaceId === 'builtin' || name !== undefined) return fail('INVALID_ARGUMENT');
        const meta = readCredentialMeta(root, replaceId);
        if (meta.runtime !== runtime) return fail('CREDENTIAL_RUNTIME_MISMATCH');
        if (meta.kind !== 'login') return fail('INVALID_ARGUMENT');
        session.observeChange = () => observeCredentialChange(root, observe, classifyCredentialUse(replaceId, runtime), readIdentity);
        const needed = confirmation(await session.observeChange());
        if (needed && confirmed !== true) return needed;
      } else {
        if (typeof name !== 'string' || !name.trim()) return fail('INVALID_ARGUMENT');
        session.name = name.trim();
        if (savedMetadata(root).some(meta => meta.runtime === runtime && meta.name === session.name)) {
          return fail('CREDENTIAL_NAME_TAKEN');
        }
      }
      await lock(root, () => {
        const t0 = now();
        cleanupStaleCredentials(root, t0);
        session.startDeadline = t0 + START_TIMEOUT_MS;
        session.dirDeadline = session.startDeadline + login.ttlMs + GRACE_MS;
        session.dir = path.join(credentialStoreRoot(root), '.login-' + session.dirDeadline + '-' + randomBytes(4).toString('hex'));
        fs.mkdirSync(session.dir, { mode: 0o700 });
      });
      const env = launchEnvironment(root, process.env, { runtimeEnv: adapter.launch?.env });
      for (const key of credentials.envKeys) delete env[key];
      session.env = env;
      const signal = session.abort.signal;
      const spawn = (command, args, options) => {
        const { handle, untrack } = spawnLogin(command, args, options, { root, dir: session.dir, signal, spawnProcess });
        Object.assign(session, { handle, untrack });
        return handle;
      };
      let timer;
      try {
        const result = await Promise.race([
          login.start({ dir: session.dir, env, spawn, signal }),
          new Promise(resolve => { timer = schedule(() => resolve(null), Math.max(0, session.startDeadline - now())); }),
        ]);
        if (!result || now() > session.startDeadline || !verificationUrl(result.url, login.verificationOrigins)) throw new Error();
        const { handle, url, userCode, needsCode } = result;
        if (handle !== session.handle) throw new Error();
        const loginId = randomBytes(16).toString('hex');
        const expiresAt = now() + login.ttlMs;
        Object.assign(session, { loginId, url, userCode, needsCode, expiresAt });
        sessions.set(loginId, session);
        session.expiry = schedule(() => close(session, { state: 'expired' }), expiresAt - now());
        if (handle.exited) drive(session);
        else void handle.closed.then(() => drive(session));
        const { userCodeHint } = login;
        return success({ loginId, url, ...(userCode !== undefined && { userCode }), needsCode, expiresAt,
          ...(userCode !== undefined && userCodeHint !== undefined && { userCodeHint }) });
      } catch {
        session.abort.abort();
        await session.handle?.closed;
        discard(session);
        return fail('LOGIN_FAILED');
      } finally {
        unschedule(timer);
      }
    } catch (error) {
      if (session.dir) discard(session);
      return safeStoreError(error);
    }
  }

  async function submitLoginCode({ loginId, code }) {
    const session = sessions.get(loginId);
    if (!session) return fail('LOGIN_NOT_FOUND');
    if (!session.needsCode) return fail('INVALID_ARGUMENT');
    if (session.state === 'expired') return fail('LOGIN_EXPIRED');
    if (session.state !== 'waiting') return fail('INVALID_ARGUMENT');
    if (typeof code !== 'string' || code.length > 4096 || !code.trim() || /[\r\n]/.test(code)) return fail('INVALID_ARGUMENT');
    if (session.login.poll(session.handle).done) return fail('LOGIN_EXPIRED');
    session.login.submit(session.handle, code.trim() + '\n');
    session.state = 'verifying';
    return success();
  }

  function loginStatus({ loginId }) {
    const session = sessions.get(loginId);
    if (!session) return fail('LOGIN_NOT_FOUND');
    const { state, expiresAt, needsCode, url, userCode, credentialId, restart, error } = session;
    return success({ state, expiresAt, needsCode,
      ...(pending(session) && { url, ...(userCode !== undefined && { userCode }) }),
      ...(state === 'succeeded' && { credentialId, ...(restart && { restart }) }),
      ...(error && { error }) });
  }

  async function cancelLogin({ loginId }) {
    const session = sessions.get(loginId);
    if (!session) return fail('LOGIN_NOT_FOUND');
    if (session.closing) await session.closing;
    else if (!session.committed && pending(session)) {
      session.cancelRequested = true;
      await close(session, { state: 'cancelled' });
    }
    return success();
  }

  return { startLogin, submitLoginCode, loginStatus, cancelLogin };
}

export const { startLogin, submitLoginCode, loginStatus, cancelLogin } = createLoginOperations();
