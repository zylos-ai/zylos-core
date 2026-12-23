import { createSessionOps } from '../session-ops.js';
import { checkAuth } from '../agy/auth.js';
import { getRuntime } from '../index.js';
import { launchEnvironment } from '../session-command.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';


function probeExecutor({ status = 200, error = null, inspect = () => {} } = {}) {
  return (command, args, options, callback) => {
    const stdin = new PassThrough();
    let input = '';
    stdin.on('data', chunk => { input += chunk; });
    stdin.on('finish', () => {
      inspect({ command, args, options, input });
      callback(error, String(status));
    });
    return { stdin };
  };
}

async function fixture(t, contents = '') {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-adapter-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  if (contents) await fs.writeFile(path.join(root, '.env'), contents);
  // Unit probes must never fall back to a real curl if their transport seam
  // changes. Only explicitly injected executors can make a request here.
  const bin = path.join(root, 'empty-bin');
  await fs.mkdir(bin);
  return { root, env: { HOME: root, PATH: bin } };
}

for (const status of [200, 400, 401, 403, 429, 500]) test(`agy auth classifies HTTP ${status} without exposing the credential`, async t => {
  const f = await fixture(t, 'GEMINI_API_KEY=test-secret\n');
  let calls = 0;
  const adapterOptions = { ...f, execFile: probeExecutor({ status, inspect: ({ command, args, options, input }) => {
    calls++;
    assert.equal(command, 'curl');
    assert.equal(args[0], '-q');
    assert.equal(args[args.indexOf('--url') + 1], 'https://generativelanguage.googleapis.com/v1beta/models');
    assert.equal(args[args.indexOf('--header') + 1], '@-');
    assert.equal(args.includes('--location'), false);
    assert.equal(JSON.stringify(args).includes('test-secret'), false);
    assert.equal(input, 'x-goog-api-key: test-secret\n');
    assert.equal(options.timeout, 11_000);
    assert.equal(options.env.GEMINI_API_KEY, 'test-secret');
  } }) };
  const result = await checkAuth(adapterOptions);
  assert.equal(result.status, status === 200 ? 'success' : [400, 401, 403].includes(status) ? 'failure' : 'uncertain');
  assert.equal(JSON.stringify(result).includes('test-secret'), false);
  assert.equal(calls, 1);
});

test('agy session launch and auth probe use the Gemini base URL from .env alone', async t => {
  const baseUrl = 'https://relay.example/antigravity';
  const f = await fixture(t, `GEMINI_API_KEY=dummy-gemini-key\nGOOGLE_GEMINI_BASE_URL=${baseUrl}\n`);
  const { launch } = await getRuntime('agy');
  const sessionEnv = launchEnvironment(f.root, f.env, { runtimeEnv: launch.env });
  const probeUrls = [];
  const execFile = probeExecutor({ inspect: ({ args }) => {
    probeUrls.push(args[args.indexOf('--url') + 1]);
  } });

  assert.deepEqual(await checkAuth({ ...f, execFile }), { status: 'success', reason: 'http_probe_200' });
  assert.deepEqual({
    sessionBaseUrl: sessionEnv.GOOGLE_GEMINI_BASE_URL,
    probeUrls,
  }, {
    sessionBaseUrl: baseUrl,
    probeUrls: [`${baseUrl}/v1beta/models`],
  });
});

test('agy auth uses the default Gemini endpoint when no base URL is configured', async t => {
  const f = await fixture(t, 'GEMINI_API_KEY=dummy-gemini-key\n');
  const probeUrls = [];
  const execFile = probeExecutor({ inspect: ({ args }) => {
    probeUrls.push(args[args.indexOf('--url') + 1]);
  } });

  assert.deepEqual(await checkAuth({ ...f, execFile }), { status: 'success', reason: 'http_probe_200' });
  assert.deepEqual(probeUrls, ['https://generativelanguage.googleapis.com/v1beta/models']);
});

test('agy auth probes the models URL from the launch environment once', async t => {
  const key = 'dummy-gemini-key';
  const cases = [
    ['', 'https://generativelanguage.googleapis.com/v1beta/models', null],
    ['https://relay.example/antigravity', 'https://relay.example/antigravity/v1beta/models', null],
    ['https://relay.example/antigravity/', 'https://relay.example/antigravity/v1beta/models', null],
    ['https://relay.example', 'https://relay.example/v1beta/models', null],
    ['https://relay.example/tenant[1-2]', 'https://relay.example/tenant[1-2]/v1beta/models', null],
    ['https://relay.example/antigravity', 'https://relay.example/antigravity/v1beta/models', new Error('relay unreachable')],
  ];
  for (const [base, expectedUrl, error] of cases) {
    const override = 'ZYLOS_TMUX_ENV=GOOGLE_GEMINI_BASE_URL\nGOOGLE_GEMINI_BASE_URL=' + base + '\n';
    const f = await fixture(t, 'GEMINI_API_KEY=' + key + '\n' + override);
    let calls = 0;
    const execFile = probeExecutor({ error, inspect: ({ command, args, input }) => {
      calls++;
      assert.equal(command, 'curl');
      assert.equal(args[args.indexOf('--url') + 1], expectedUrl);
      assert.equal(args[args.indexOf('--proto') + 1], '=https');
      assert.equal(args.includes('--globoff'), true);
      assert.equal(args.includes('--location'), false);
      assert.equal(args.some(arg => arg.includes(key)), false);
      assert.equal(input, 'x-goog-api-key: ' + key + '\n');
    } });
    assert.deepEqual(await checkAuth({ ...f, execFile }), error
      ? { status: 'uncertain', reason: 'http_probe_network_error' }
      : { status: 'success', reason: 'http_probe_200' });
    assert.equal(calls, 1);
  }
});

test('agy auth sends no request for an invalid launch base URL', async t => {
  for (const base of ['http://relay.example', 'not a url', 'https://u:p@relay.example', 'https://relay.example?query']) {
    const f = await fixture(t, 'GEMINI_API_KEY=dummy-gemini-key\nZYLOS_TMUX_ENV=GOOGLE_GEMINI_BASE_URL\nGOOGLE_GEMINI_BASE_URL=' + base + '\n');
    let calls = 0;
    const result = await checkAuth({ ...f, execFile: () => { calls++; } });
    assert.deepEqual(result, { status: 'uncertain', reason: 'http_probe_base_url_invalid' });
    assert.equal(calls, 0);
  }
});

for (const separator of ['\r', '\n', '\r\n']) test(`agy auth rejects ${JSON.stringify(separator)} key headers before starting a request`, async t => {
  const f = await fixture(t);
  let calls = 0;
  const adapterOptions = { ...f, env: { ...f.env, GEMINI_API_KEY: `key${separator}Injected: value` }, execFile: () => { calls++; } };
  assert.deepEqual(await checkAuth(adapterOptions), { status: 'uncertain', reason: 'http_probe_network_error' });
  assert.equal(calls, 0);
});

test('agy subscription probe distinguishes a missing login from an inconclusive process failure', async t => {
  const fixtureOptions = await fixture(t);
  for (const [error, output, expected] of [
    [null, 'Models available', 'success'],
    [{ code: 1 }, 'Please sign in to view available models.', 'failure'],
    [{ code: 1 }, 'Service could not be reached.', 'uncertain'],
    [{ signal: 'SIGKILL', code: null }, 'Please sign in', 'uncertain'],
  ]) {
    const probe = await checkAuth({ ...fixtureOptions, command: '/fixture/agy', execFile(command, args, options, callback) {
      assert.equal(command, '/fixture/agy');
      assert.deepEqual(args, ['--settings', '{"modelProvider":""}', 'models']);
      assert.equal(options.env.GEMINI_API_KEY, undefined);
      callback(error, '', output);
    } });
    assert.equal(probe.status, expected);
    if (expected === 'failure') assert.equal(probe.reason, 'not_logged_in');
  }
});

test('agy always uses one guarded bracketed paste even when the caller disables it', async () => {
  const calls = [];
  let file;
  const connection = {
    commandBatch: async commands => {
      file = commands[0][3];
      assert.equal(await fs.readFile(file, 'utf8'), 'one\ntwo\nthree');
      assert.equal(commands[1][0], 'paste-buffer');
      assert.equal(commands[1].includes('-p'), true);
      calls.push('paste');
    },
    cleanupBuffer: async () => calls.push('cleanup'),
  };
  const adapter = createSessionOps({ dependencies: { revalidateSessionTarget: async () => calls.push('guard') } });
  await adapter.sendText({ runtime: 'agy', target: { paneId: '%1' }, connection, text: 'one\ntwo\nthree', bracketedPaste: false });
  assert.deepEqual(calls, ['guard', 'paste', 'cleanup']);
  await assert.rejects(fs.stat(file), { code: 'ENOENT' });
});
