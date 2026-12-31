import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { Writable } from 'node:stream';
import { assertIsolatedTestHome } from '../../test-home-guard.js';
import { checkAccount } from '../../credentials/account.js';
import { launchEnvironment } from '../session-command.js';
import { credentials } from '../agy/credentials.js';
import { dream } from '../agy/dream.js';
import { infer } from '../agy/infer.js';
import { ensureLoginLinks, readLoginTokens } from '../agy/login.js';
import { buildArgs } from '../agy/launch.js';
import { removeOwnedTree } from '../../../../skills/comm-bridge/scripts/remove-owned-tree.js';

assertIsolatedTestHome();
const stem = 'antigravity-oauth-token';

test('Antigravity treats an HTTP 400 key response as unauthorized', async () => {
  const result = await credentials.verify({ kind: 'api-key', secret: 'fixture' }, {
    execFile(_command, _args, _options, done) {
      done(null, '400');
      return { stdin: new Writable({ write(_chunk, _encoding, next) { next(); } }) };
    },
  });
  assert.deepEqual(result, { ok: false, reason: 'unauthorized' });
});

test('Antigravity uses subscription settings, copies only saved token files and marks onboarding complete', async t => {
  const root = fs.mkdtempSync(path.join(process.env.ZYLOS_DIR, 'agy-login-'));
  t.after(() => removeOwnedTree(process.env.ZYLOS_DIR, root));
  const credential = { id: 'fixture00001', kind: 'login', dir: path.join(root, 'saved') };
  const source = path.join(credential.dir, 'antigravity-cli');
  const cwd = path.join(root, 'work');
  fs.mkdirSync(path.join(source, 'cache'), { recursive: true });
  fs.mkdirSync(cwd);
  fs.writeFileSync(path.join(source, stem + '-unified'), 'saved fixture');
  fs.writeFileSync(path.join(source, stem + '-unified-session'), '');
  fs.writeFileSync(path.join(source, 'cache', stem), 'ignore');
  fs.writeFileSync(path.join(source, stem + 's.bak'), 'ignore');
  fs.symlinkSync(path.join(source, stem + '-unified'), path.join(source, stem + '-link'));
  const env = launchEnvironment(root, { ...process.env, GEMINI_API_KEY: 'fixture' }, {
    credential, adapter: { credentials },
  });
  assert.equal(env.GEMINI_API_KEY, undefined);
  assert.equal(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, 'true');
  const args = buildArgs({ mode: 'default' }, { root, env, credential, defaultModel: {} });
  assert.equal(args[args.indexOf('--gemini_dir') + 1], credential.dir);
  assert.ok(args.includes('--no-server'));
  assert.equal(JSON.parse(args[args.indexOf('--settings') + 1]).modelProvider, '');
  const onboardingFile = path.join(source, 'cache', 'onboarding.json');
  ensureLoginLinks(credential.dir, env);
  assert.deepEqual(JSON.parse(fs.readFileSync(onboardingFile, 'utf8')), {
    consumerOnboardingComplete: true,
    onboardingComplete: true,
  });
  assert.equal(fs.statSync(onboardingFile).mode & 0o777, 0o600);
  fs.writeFileSync(onboardingFile, JSON.stringify({
    consumerOnboardingComplete: false,
    onboardingComplete: false,
    colorScheme: 'dark',
  }));
  ensureLoginLinks(credential.dir, env);
  assert.deepEqual(JSON.parse(fs.readFileSync(onboardingFile, 'utf8')), {
    consumerOnboardingComplete: true,
    onboardingComplete: true,
    colorScheme: 'dark',
  });
  assert.deepEqual(readLoginTokens(credential.dir).map(token => token.name).sort(),
    [stem + '-unified', stem + '-unified-session']);
  assert.equal(await infer.localSignIn({ env, credential }), 'signed_in');
  const prepared = dream.prepare({ cwd, env, credential, model: 'test', instructions: '', input: '' });
  const target = path.join(prepared.accountContext.dir, 'antigravity-cli');
  assert.equal(prepared.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, 'true');
  assert.equal(JSON.parse(prepared.args[prepared.args.indexOf('--settings') + 1]).modelProvider, '');
  assert.deepEqual(fs.readdirSync(target).filter(name => name.startsWith(stem)).sort(),
    [stem + '-unified', stem + '-unified-session']);
  for (const [suffix, bytes] of [['-unified', 'saved fixture'], ['-unified-session', '']]) {
    const file = path.join(target, stem + suffix);
    assert.equal(fs.readFileSync(file, 'utf8'), bytes);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  }
  assert.equal(fs.statSync(target).mode & 0o777, 0o700);
  const open = fs.openSync;
  for (const code of ['EIO', 'ENOENT']) {
    const stub = t.mock.method(fs, 'openSync', (file, ...options) => {
      if (file === path.join(source, stem + '-unified-session')) throw Object.assign(new Error(code), { code });
      return open(file, ...options);
    });
    assert.equal(await infer.localSignIn({ env, credential }), 'unknown');
    assert.throws(() => dream.prepare({ cwd, env, credential, model: 'test', instructions: '', input: '' }), { code });
    stub.mock.restore();
  }
  fs.unlinkSync(path.join(source, stem + '-unified'));
  assert.equal(await infer.localSignIn({ env, credential }), 'signed_out');
  assert.throws(() => dream.prepare({ cwd, env, credential, model: 'test', instructions: '', input: '' }));
});

test('subscription account checking rejects a missing or out-of-directory account context', async t => {
  const root = fs.mkdtempSync(path.join(process.env.ZYLOS_DIR, 'agy-account-'));
  t.after(() => removeOwnedTree(process.env.ZYLOS_DIR, root));
  const cwd = path.join(root, 'work');
  fs.mkdirSync(cwd);
  const credential = { kind: 'login', meta: { account: 'a@example.test' } };
  let called = 0;
  const adapter = { credentials: { accountIdentity() { called++; } } };
  for (const accountContext of [undefined, { dir: root, env: {} }]) {
    await assert.rejects(checkAccount(adapter, credential, { cwd, accountContext }), { reason: 'account_unverified' });
  }
  assert.equal(called, 0);
});
