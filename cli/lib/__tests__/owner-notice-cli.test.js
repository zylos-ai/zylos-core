import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { componentMountArgs } from '../sandbox/mounts.js';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
const scripts = '.claude/skills/comm-bridge/scripts';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notice-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const dir of ['.zylos', '.claude/skills/sample', 'components/sample', 'sock', scripts, 'sandbox/profiles/components']) {
    fs.mkdirSync(path.join(root, dir), { recursive: true, mode: 0o700 });
  }
  fs.writeFileSync(path.join(root, '.zylos/components.json'), '{"sample":{}}');
  const args = componentMountArgs(root, { name: 'sample', mount: { extraReadOnly: [], extraReadWrite: [] } }, path.join(root, 'sock'));
  for (const [i, arg] of args.entries()) {
    if (arg === '--ro-bind' && args[i + 2].startsWith('/zylos/' + scripts + '/')) {
      fs.copyFileSync(args[i + 1], path.join(root, scripts, path.basename(args[i + 2])));
    }
  }
  const capture = path.join(root, 'capture');
  const preload = path.join(root, 'capture.mjs');
  const fakeSend = path.join(root, 'fake-send.mjs');
  fs.writeFileSync(fakeSend, `
    import fs from 'node:fs';
    import { text } from 'node:stream/consumers';
    const [channel, endpoint] = process.argv.slice(2);
    const message = await text(process.stdin);
    fs.appendFileSync(process.env.CAPTURE, JSON.stringify([[channel, endpoint], message]) + '\\n');
    if (channel === 'test-channel') {
      if (process.env.SEND_MODE === 'timeout') setInterval(() => {}, 1000);
      else process.exitCode = 1;
    } else if (process.env.SEND_MODE === 'fail-all') process.exitCode = 1;
  `);
  fs.writeFileSync(preload, `
    import cp from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    import { Writable } from 'node:stream';
    import fs from 'node:fs';
    const execFile = cp.execFile;
    cp.execFile = (node, args, options, done) => process.env.SEND_MODE
      ? execFile(node, [process.env.FAKE_SEND, ...args.slice(1)], {
          ...options, timeout: Number(process.env.SEND_TIMEOUT_MS),
        }, done)
      : ({
      stdin: new Writable({ write(chunk, encoding, cb) {
        fs.appendFileSync(process.env.CAPTURE, JSON.stringify([args.slice(1), chunk.toString()]) + '\\n');
        cb();
        done(process.env.FAIL ? new Error('failed') : null);
      } }),
    });
    syncBuiltinESMExports();
  `);
  assert.ok(fs.existsSync(path.join(root, scripts, 'c4-client.mjs')));
  fs.writeFileSync(path.join(root, scripts, 'c4-client.mjs'), `
    import fs from 'node:fs';
    import { pathToFileURL } from 'node:url';
    import path from 'node:path';
    export async function callHost(action, data) {
      if (process.env.SEND_MODE) {
        const load = file => import(pathToFileURL(path.join(process.env.ZYLOS_PACKAGE_ROOT, file)));
        const { c4HostRoutes } = await load('cli/lib/sandbox/c4-host-routes.js');
        const { notifyOwner, sendOwnerAlert } = await load('skills/comm-bridge/scripts/c4-owner-alert.js');
        const route = c4HostRoutes(process.env.ZYLOS_DIR, {
          notifyOwner: (message, options) => notifyOwner(message, {
            readConfig: () => ({ alert_target: 'test-channel:owner' }),
            reportUnknown: true,
            sendAlert: (target, text) => sendOwnerAlert(target, text, options),
          }),
        }).get('/c4/' + action);
        const dispatch = await route({ component: 'sample', data, admit() {} });
        try {
          await dispatch({});
          return { status: 200, ok: true };
        } catch (error) {
          if (!error.status) throw error;
          return { status: error.status, code: error.code };
        }
      }
      fs.appendFileSync(process.env.CAPTURE, JSON.stringify([action, data]) + '\\n');
      return JSON.parse(process.env.RESPONSE);
    }
  `);
  function run(side, input, { args = [], ...env } = {}) {
    const dir = side === 'host' ? path.join(repo, 'skills/comm-bridge/scripts') : path.join(root, scripts);
    const result = spawnSync(process.execPath, ['--import', preload, path.join(dir, 'c4-owner-notice.js'), ...args], {
      input, encoding: 'utf8', timeout: 10000,
      env: { HOME: root, ZYLOS_DIR: root, ZYLOS_PACKAGE_ROOT: repo, ZYLOS_COMPONENT: 'sample',
        CAPTURE: capture, FAKE_SEND: fakeSend, SEND_TIMEOUT_MS: '750',
        RESPONSE: '{"status":200,"ok":true}', ...env },
    });
    assert.ifError(result.error);
    assert.equal(result.stdout, '');
    assert.equal(result.status, result.stderr ? 1 : 0, result.stderr);
    return result.stderr.trim();
  }
  return { root, run, calls: () => fs.existsSync(capture) ? fs.readFileSync(capture, 'utf8').trim().split('\n').map(JSON.parse) : [] };
}

test('host identifies undeclared components even with a broken profile and reports delivery failure', t => {
  const { root, run, calls } = fixture(t);
  assert.equal(run('host', ' notice '), '');
  fs.writeFileSync(path.join(root, 'sandbox/profiles/components/sample.json'), '{', { mode: 0o600 });
  assert.equal(run('host', ' notice '), '');
  const delivery = [['dashboard', 'origin'], 'Component notice from sample\nnotice\n'];
  assert.deepEqual(calls(), [delivery, delivery]);
  assert.equal(run('host', 'notice', { FAIL: '1' }), 'OWNER_NOTICE_SEND_FAILED');
});

for (const side of ['host', 'sandbox']) {
  for (const [mode, expected, destinations] of [
    ['timeout', 'OWNER_NOTICE_SEND_UNKNOWN', [['test-channel', 'owner']]],
    ['fail', '', [['test-channel', 'owner'], ['dashboard', 'origin']]],
    ['fail-all', 'OWNER_NOTICE_SEND_FAILED', [['test-channel', 'owner'], ['dashboard', 'origin']]],
  ]) {
    test(`${side} owner notice with ${mode} reports the outcome and follows the expected delivery path`, t => {
      const { root, run, calls } = fixture(t);
      fs.writeFileSync(path.join(root, '.zylos/config.json'), '{"alert_target":"test-channel:owner"}');
      const error = run(side, 'notice', { SEND_MODE: mode });
      assert.deepEqual({ error, calls: calls() }, {
        error: expected,
        calls: destinations.map(target => [target, 'Component notice from sample\nnotice\n']),
      });
    });
  }
}

test('missing or invalid host identity cannot send', t => {
  const { run, calls } = fixture(t);
  for (const ZYLOS_COMPONENT of [undefined, '']) {
    assert.equal(run('host', 'notice', { ZYLOS_COMPONENT }), 'COMPONENT_IDENTITY_REQUIRED');
  }
  for (const ZYLOS_COMPONENT of ['unknown', '../sample']) {
    assert.equal(run('host', 'notice', { ZYLOS_COMPONENT }), 'COMPONENT_IDENTITY_INVALID');
  }
  assert.deepEqual(calls(), []);
});

test('mounted sandbox client sends only text and requires an affirmative gateway response', t => {
  const { run, calls } = fixture(t);
  assert.equal(run('sandbox', ' notice ', { ZYLOS_COMPONENT: 'other' }), '');
  assert.deepEqual(calls(), [['owner-notice', { text: 'notice' }]]);
  for (const RESPONSE of ['{"status":200}', '{"status":502,"code":"SANDBOX_GATEWAY_UNAVAILABLE"}']) {
    assert.equal(run('sandbox', 'notice', { RESPONSE }), 'OWNER_NOTICE_SEND_FAILED');
  }
});

test('both commands reject bad input consistently', t => {
  const { run, calls } = fixture(t);
  for (const side of ['host', 'sandbox']) {
    for (const input of ['', '  ', 'a\0b', 'x'.repeat(65537)]) assert.equal(run(side, input), 'INVALID_ARGS');
    assert.equal(run(side, 'notice', { args: ['target'] }), 'INVALID_ARGS');
  }
  assert.deepEqual(calls(), []);
  const envelope = '[C4-JSON]\n{}';
  assert.equal(run('host', envelope), 'INVALID_ARGS');
  assert.equal(run('sandbox', envelope, { RESPONSE: '{"status":400,"code":"INVALID_ARGS"}' }), 'INVALID_ARGS');
});
