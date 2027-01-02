import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { assertIsolatedTestHome } from '../test-home-guard.js';
import { createLoginOperations } from '../credentials/login.js';
import { cleanupStaleCredentials, credentialStoreRoot, readCredentialMeta, withCredentialLock } from '../credentials/store.js';
import { removeOwnedTree } from '../../../skills/comm-bridge/scripts/remove-owned-tree.js';

assertIsolatedTestHome();
const engine = fileURLToPath(new URL('./fixtures/subscription-login-engine.js', import.meta.url));
const runtime = 'agy';
const origin = 'https://accounts.google.com';

function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(process.env.ZYLOS_DIR, 'login-'));
  const store = credentialStoreRoot(root);
  let mode = options.mode ?? 'wait';
  let handle, dir;
  let accepted = true;
  const logs = [];
  const login = {
    verificationOrigins: [origin], ttlMs: 300_000,
    async start({ dir: saved, env, spawn }) {
      dir = saved;
      handle = spawn(process.execPath, [engine, dir, options.url ?? origin, mode], {
        env, parse(stdout) {
          const newline = stdout.indexOf('\n');
          return newline < 0 ? null : { url: stdout.slice(0, newline), needsCode: mode === 'wait' };
        },
      });
      const link = await handle.link;
      return link && { ...link, handle };
    },
    cancel: child => child.cancel(),
    poll: child => ({ done: child.exited }),
    submit: (child, code) => child.submit(code),
    finalize: () => {},
  };
  const ops = createLoginOperations({
    root, log: entry => logs.push(entry), observe: async () => ({ groups: [], groupsComplete: true }),
    runtimeFor: async () => ({ credentials: { login, kinds: { login: {} }, envKeys: [], accountIdentity: async () => ({ ok: true, account: 'account-fixture' }),
      verify: async () => accepted ? { ok: true } : { ok: false, reason: 'unauthorized' } } }),
    ...options.operations,
  });
  t.after(async () => {
    await handle?.cancel();
    removeOwnedTree(process.env.ZYLOS_DIR, root);
  });
  return { root, store, logs, ops, handle: () => handle, dir: () => dir, mode: value => { mode = value; }, rejectVerification: () => { accepted = false; } };
}

async function terminal(ops, loginId, state) {
  for (let index = 0; index < 2000; index++) {
    const { data } = ops.loginStatus({ loginId });
    if (data.state === state) return data;
    await delay(5);
  }
  assert.fail('Login did not reach ' + state);
}

test('a waiting login returns its link and cancellation waits for the child before cleanup', async t => {
  const f = fixture(t);
  const { data } = await f.ops.startLogin({ runtime, name: 'Test' });
  assert.equal(data.url, origin);
  assert.equal(f.handle().exited, false);
  await f.ops.cancelLogin({ loginId: data.loginId });
  assert.equal(f.handle().exited, true);
  assert.equal(f.ops.loginStatus(data).data.state, 'cancelled');
  assert.deepEqual(fs.readdirSync(f.store), ['.lock']);
});

test('a completed login saves a credential and renewal keeps its ID and changes its revision', async t => {
  const notifications = [];
  let selected;
  const observe = async (_baseline, _mode, { identity }) => {
    await identity('origin');
    return { groupsComplete: true, groups: [{ sessionGroup: 'origin', status: 'restart_needed',
      liveRuntime: runtime, inherits: true, runId: 'fixture-run' }] };
  };
  const f = fixture(t, { mode: 'success', operations: {
    observe, readIdentity: async () => ({ launchConfig: { credential: selected } }),
    restart: async () => ({ status: 'accepted' }),
    notify: async (...args) => {
      notifications.push(args);
      return true;
    },
  } });
  const created = await f.ops.startLogin({ runtime, name: 'Test' });
  const initial = await terminal(f.ops, created.data.loginId, 'succeeded');
  const old = readCredentialMeta(f.root, initial.credentialId);
  assert.equal(old.account, 'account-fixture');
  selected = old.id;
  const originalEngine = f.handle();
  const refused = await f.ops.startLogin({ runtime, replaceId: old.id });
  assert.equal(refused.error.code, 'CONFIRMATION_REQUIRED');
  assert.deepEqual(refused.error.affected, [{ sessionGroup: 'origin', runId: 'fixture-run' }]);
  assert.equal(f.handle(), originalEngine);
  fs.writeFileSync(path.join(f.store, old.id, 'old-only'), 'fixture');
  const restarted = await f.ops.startLogin({ runtime, replaceId: old.id, confirmed: true });
  const renewed = await terminal(f.ops, restarted.data.loginId, 'succeeded');
  assert.equal(renewed.credentialId, old.id);
  assert.notEqual(readCredentialMeta(f.root, old.id).rev, old.rev);
  assert.equal(fs.existsSync(path.join(f.store, old.id, 'old-only')), false);
  const current = readCredentialMeta(f.root, old.id);
  f.rejectVerification();
  const invalid = await f.ops.startLogin({ runtime, replaceId: old.id, confirmed: true });
  await terminal(f.ops, invalid.data.loginId, 'failed');
  assert.deepEqual(readCredentialMeta(f.root, old.id), current);
  assert.deepEqual(notifications, [[runtime, { credential: old.id }]]);
});

test('expiry cleanup keeps active login directories and removes expired directories', async t => {
  const f = fixture(t);
  await withCredentialLock(f.root, () => {
    for (const deadline of [99, 101]) fs.mkdirSync(path.join(f.store, '.login-' + deadline + '-abcdef01'));
    cleanupStaleCredentials(f.root, 100);
  });
  assert.deepEqual(fs.readdirSync(f.store).sort(), ['.lock', '.login-101-abcdef01']);
});

test('login rejects an untrusted verification origin and cleans up the process', async t => {
  const f = fixture(t, { url: 'https://example.test/sign-in' });
  const result = await f.ops.startLogin({ runtime, name: 'Test' });
  assert.equal(result.error.code, 'LOGIN_FAILED');
  assert.doesNotMatch(JSON.stringify(result), /example\.test/);
  assert.equal(f.handle().exited, true);
  assert.deepEqual(fs.readdirSync(f.store), ['.lock']);
});

test('authorization codes cannot inject lines or escape through captured child output', async t => {
  const f = fixture(t);
  const { data } = await f.ops.startLogin({ runtime, name: 'Test' });
  const code = 'fixture-input';
  assert.equal((await f.ops.submitLoginCode({ loginId: data.loginId, code: code + '\nsecond' })).error.code, 'INVALID_ARGUMENT');
  assert.equal(f.ops.loginStatus(data).data.state, 'waiting');
  const submitted = await f.ops.submitLoginCode({ loginId: data.loginId, code });
  assert.equal(submitted.ok, true);
  const status = await terminal(f.ops, data.loginId, 'failed');
  assert.equal(status.error.code, 'LOGIN_FAILED');
  assert.doesNotMatch(JSON.stringify([status, submitted, f.logs]), /fixture-input|CHILD_OUTPUT_SENTINEL/);
  await f.ops.cancelLogin(data);
  assert.deepEqual(fs.readdirSync(f.store), ['.lock']);
});

test('expired login ends the child and removes its temporary directory', { timeout: 3000 }, async t => {
  let now = Date.now();
  const timers = new Map();
  const f = fixture(t, { operations: {
    now: () => now,
    schedule(callback, duration) {
      const timer = { at: now + duration };
      timers.set(timer, callback);
      return timer;
    },
    unschedule: timer => timers.delete(timer),
  } });
  const { data } = await f.ops.startLogin({ runtime, name: 'Expiry' });
  assert.equal(f.ops.loginStatus(data).data.state, 'waiting');
  now = data.expiresAt + 1;
  for (const [timer, callback] of [...timers]) {
    if (timer.at <= now && timers.delete(timer)) await callback();
  }
  assert.equal(f.ops.loginStatus(data).data.state, 'expired');
  assert.equal(f.handle().exited, true);
  assert.deepEqual(fs.readdirSync(f.store), ['.lock']);
});
