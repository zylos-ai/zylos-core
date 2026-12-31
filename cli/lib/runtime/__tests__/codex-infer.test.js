// Uses a synthetic CLI subprocess. Run in the isolated test runner when
// inference preparation, image argv, output limits, or event decoding change.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { infer } from '../codex/infer.js';
import { dream } from '../codex/dream.js';

test('inference keeps terminal events and bounds the answer file', { timeout: 5000 }, async t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-infer-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const executable = path.join(cwd, 'fake-cli');
  fs.writeFileSync(executable, `#!${process.execPath}
console.log(JSON.stringify([{name:'synthetic-mcp'}]));
`, { mode: 0o700 });
  const prepared = await infer.prepare({
    system: 'Instructions', cwd, env: { ...process.env, CODEX_BIN: executable }, model: 'test', effort: 'high',
    messages: [{ role: 'user', parts: [
      { type: 'text', text: 'Literal [image 1]' },
      { type: 'image', index: 1, media_type: 'image/png', data: 'YQ==' },
      { type: 'image', index: 2, media_type: 'image/jpeg', data: 'Yg==' },
    ] }],
  });
  assert.equal(prepared.args.filter(arg => arg === '--json').length, 1);
  assert.equal(prepared.args.at(-2), '--json');
  assert.deepEqual(prepared.args.slice(-6), [
    '-i', path.join(cwd, 'image-1.png'), '-i', path.join(cwd, 'image-2.jpg'), '--json', '-',
  ]);
  assert.equal(prepared.stdin, 'Literal [image 1]\n[image 1]\n[image 2]');
  for (const [file, content] of [['image-1.png', 'a'], ['image-2.jpg', 'b']]) {
    assert.equal(fs.readFileSync(path.join(cwd, file), 'utf8'), content);
    assert.equal(fs.statSync(path.join(cwd, file)).mode & 0o777, 0o600);
  }
  assert.equal(Object.hasOwn(prepared, 'stdoutLinePrefix'), false);
  assert.ok(prepared.args.some(arg => arg === 'mcp_servers={"synthetic-mcp"={enabled=false}}'));
  const answer = prepared.args[prepared.args.indexOf('--output-last-message') + 1];
  fs.writeFileSync(answer, 'ok');
  // Event types and fatal-error semantics:
  // https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/exec/src/exec_events.rs
  const complete = JSON.stringify({ type: 'turn.completed',
    usage: { input_tokens: 12, cached_input_tokens: 8, output_tokens: 6 } });
  assert.deepEqual(prepared.decode(complete), {
    text: 'ok', usage: { input_tokens: 12, output_tokens: 6 }, entries: dream.decodeUsage(complete, 'test'),
  });
  // Also exercise the checked-in CLI capture with its full JSONL event stream.
  const captured = fs.readFileSync(new URL('./fixtures/codex-0.166.0-3cmds-stdout.jsonl', import.meta.url), 'utf8');
  const capturedCompletion = captured.trimEnd().split('\n').at(-1);
  assert.deepEqual(prepared.decode(captured), {
    text: 'ok', usage: { input_tokens: 71903, output_tokens: 102 },
    entries: dream.decodeUsage(capturedCompletion, 'test'),
  });
  for (const type of ['turn.failed', 'error']) {
    assert.throws(() => prepared.decode(JSON.stringify({ type }) + '\n' + complete));
  }
  assert.throws(() => prepared.decode('{"type":"turn.started"}'));
  assert.throws(() => prepared.decode('{"type":"turn.completed"}'));
  fs.truncateSync(answer, 4 * 1024 * 1024 + 1);
  assert.throws(() => prepared.decode(complete));
});

test('inference omits the reasoning effort override for models with no effort', { timeout: 5000 }, async t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-no-effort-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const executable = path.join(cwd, 'fake-cli');
  fs.writeFileSync(executable, '#!' + process.execPath + '\nconsole.log("[]");\n', { mode: 0o700 });
  const prepared = await infer.prepare({
    cwd, env: { ...process.env, CODEX_BIN: executable }, model: 'test', messages: [],
  });
  assert.equal(prepared.args.some(arg => arg.startsWith('model_reasoning_effort=')), false);
});

test('local inference sign-in reads the effective Codex home and checks CLI status asynchronously', async t => {
  const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-infer-auth-'));
  t.after(() => fs.rmSync(codexHome, { recursive: true, force: true }));
  const authFile = path.join(codexHome, 'auth.json');
  const env = { CODEX_HOME: codexHome };
  const options = { executable: '/fixture/codex', env };
  fs.writeFileSync(authFile, JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'synthetic' }));
  const status = (stderr, error) => infer.localSignIn({
    ...options,
    async execute(executable, args, config) {
      assert.equal(executable, options.executable);
      assert.deepEqual(args, ['login', 'status']);
      assert.equal(config.env, env);
      if (error) throw Object.assign(new Error('mock probe'), { ...error, stderr });
      return { stderr };
    },
  });
  assert.equal(await status(''), 'signed_in');
  fs.writeFileSync(authFile, JSON.stringify({ auth_mode: 'chatgpt' }));
  assert.equal(await status('Logged in using ChatGPT'), 'signed_in');
  assert.equal(await status('Not logged in', { code: 1 }), 'signed_out');
  assert.equal(await status('Not logged in', { code: null, signal: 'SIGKILL' }), 'unknown');
});

test('Codex background execution uses the same explicit credential provider as launch', async t => {
  const { credentials } = await import('../codex/credentials.js');
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-credential-args-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const executable = path.join(cwd, 'fake-cli');
  fs.writeFileSync(executable, '#!' + process.execPath + '\nconsole.log("[]");\n', { mode: 0o700 });
  const options = {
    cwd, env: { ...process.env, CODEX_BIN: executable }, model: 'test',
    instructions: '', input: '', messages: [], tools: false,
  };
  for (const adapter of [dream, infer]) {
    const defaults = await adapter.prepare(options);
    const builtin = await adapter.prepare({ ...options, credential: { builtin: true } });
    assert.deepEqual(builtin.args, defaults.args);
    for (const [baseUrl, provider, address] of [
      [undefined, 'model_provider="openai"', 'openai_base_url="https://api.openai.com/v1"'],
      ['https://fixture.invalid/v1', 'model_provider="zcred"', 'model_providers.zcred.base_url="https://fixture.invalid/v1"'],
    ]) {
      const credential = { dir: cwd, baseUrl };
      const launchArgs = credentials.launch(credential).args;
      const { args } = await adapter.prepare({ ...options, credential });
      assert.ok(launchArgs.includes(provider));
      assert.ok(launchArgs.includes(address));
      assert.equal(launchArgs.filter(arg => arg === 'cli_auth_credentials_store="file"').length, 1);
      assert.equal(args.filter(arg => arg.startsWith('model_provider=')).length, 1);
      const start = args.indexOf(provider) - 1;
      assert.deepEqual(args.slice(start, start + launchArgs.length), launchArgs);
      assert.deepEqual([...args.slice(0, start), ...args.slice(start + launchArgs.length)], builtin.args);
    }
  }
});

test('Codex subscription commands keep the file store and ChatGPT endpoint', async t => {
  const { credentials } = await import('../codex/credentials.js');
  const { buildArgs } = await import('../codex/launch.js');
  const cwd = fs.mkdtempSync(path.join(process.env.ZYLOS_DIR, 'codex-login-args-'));
  const executable = path.join(cwd, 'fake-cli');
  fs.writeFileSync(executable, '#!' + process.execPath + '\nconsole.log("[]");\n', { mode: 0o700 });
  t.after(() => {
    for (const file of fs.readdirSync(cwd)) fs.unlinkSync(path.join(cwd, file));
    fs.rmdirSync(cwd);
  });
  const credential = { kind: 'login', dir: cwd };
  const env = { ...process.env, CODEX_BIN: executable, CODEX_HOME: cwd };
  fs.writeFileSync(path.join(cwd, 'config.toml'), 'model_provider="other"\ncli_auth_credentials_store="keyring"\n');
  const expected = [
    'cli_auth_credentials_store="file"', 'model_provider="openai"',
    'openai_base_url="https://chatgpt.com/backend-api/codex"',
  ];
  const launch = buildArgs({ mode: 'default' }, { credential, env });
  const background = await dream.prepare({ instructions: '', input: '', cwd, env, model: 'test', credential });
  assert.equal(credentials.launch(credential).env.CODEX_HOME, cwd);
  for (const args of [launch, background.args]) {
    assert.deepEqual(args.filter(arg => /^(cli_auth_credentials_store|model_provider|openai_base_url)=/.test(arg)), expected);
    for (const value of expected) assert.equal(args[args.indexOf(value) - 1], '-c');
  }
  assert.ok(expected.every(value => background.args.indexOf(value) < background.args.indexOf('exec')));
  const status = async (_command, args, options) => {
    assert.deepEqual(args, ['-c', expected[0], 'login', 'status']);
    assert.equal(options.env.CODEX_HOME, cwd);
    return { stdout: 'Logged in using ChatGPT', stderr: '' };
  };
  assert.equal((await credentials.verify(credential, { env, execFile: status })).ok, true);
  assert.equal(await infer.localSignIn({ executable, env, credential, execute: status }), 'signed_in');
  const start = await credentials.login.start({ dir: cwd, env, spawn(command, args, options) {
    assert.equal(command, executable);
    assert.deepEqual(args, ['-c', expected[0], 'login', '--device-auth']);
    assert.equal(options.env.CODEX_HOME, cwd);
    return { link: Promise.resolve(options.parse('https://auth.openai.com/codex/device\nEnter this one-time code\nABCD-EFGHI\n')) };
  } });
  assert.equal(start.userCode, 'ABCD-EFGHI');
});

test('Codex creates a private shared sessions directory before linking credential storage', async t => {
  const { ensureCredentialLinks } = await import('../codex/credentials.js');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-link-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, 'credential');
  fs.mkdirSync(dir);
  ensureCredentialLinks(dir, { HOME: home });
  const shared = path.join(home, '.codex');
  const sessions = path.join(shared, 'sessions');
  assert.equal(fs.realpathSync(path.join(dir, 'sessions')), sessions);
  assert.equal(fs.statSync(sessions).mode & 0o777, 0o700);
  assert.equal(fs.existsSync(path.join(shared, 'config.toml')), false);
});

test('Codex cleans up failed link replacements and probes the saved address', async t => {
  const { credentials, ensureCredentialLinks } = await import('../codex/credentials.js');
  const home = fs.mkdtempSync(path.join(process.env.ZYLOS_DIR, 'codex-credential-address-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const shared = path.join(home, '.codex');
  const dir = path.join(home, 'credential');
  fs.mkdirSync(shared);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(shared, 'config.toml'), 'openai_base_url="https://shared.invalid/v1"\n');
  const configLink = path.join(dir, 'config.toml');
  fs.symlinkSync(path.join(home, 'old-config.toml'), configLink);
  const rename = fs.renameSync;
  const failedRename = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === configLink) throw Object.assign(new Error('fixture rename denied'), { code: 'EACCES' });
    return rename(from, to);
  });
  assert.throws(() => ensureCredentialLinks(dir, { HOME: home }), {
    code: 'CREDENTIAL_UNAVAILABLE', reason: 'corrupt',
  });
  failedRename.mock.restore();
  assert.deepEqual(fs.readdirSync(dir), ['config.toml']);
  credentials.store(dir, { secret: 'fixture key' }, { env: { HOME: home } });
  assert.equal(fs.realpathSync(configLink), path.join(shared, 'config.toml'));
  assert.equal(fs.statSync(path.join(dir, 'auth.json')).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['auth.json', 'config.toml', 'sessions']);
  const urls = [];
  const fetch = async (url, options) => {
    urls.push(url);
    assert.equal(options.headers.Authorization, 'Bearer fixture key');
    return { status: 200 };
  };
  assert.deepEqual(await credentials.verify({ dir, baseUrl: 'https://selected.invalid/v1' }, { fetch }), { ok: true });
  assert.deepEqual(await credentials.verify({ dir, baseUrl: null }, { fetch }), { ok: true });
  assert.deepEqual(urls, ['https://selected.invalid/v1/models', 'https://api.openai.com/v1/models']);
});
