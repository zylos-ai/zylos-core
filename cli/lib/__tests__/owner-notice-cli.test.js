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
  const pipeHolderPid = path.join(root, 'pipe-holder-pid');
  t.after(() => {
    try {
      if (fs.existsSync(pipeHolderPid)) {
        process.kill(Number(fs.readFileSync(pipeHolderPid, 'utf8')), 'SIGTERM');
      }
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  const preload = path.join(root, 'capture.mjs');
  const fakeSend = fileURLToPath(new URL('./fixtures/owner-notice-send.mjs', import.meta.url));
  fs.writeFileSync(preload, `
    import cp from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    import { Writable } from 'node:stream';
    import fs from 'node:fs';
    const execFile = cp.execFile;
    const setTimeout = globalThis.setTimeout;
    globalThis.setTimeout = (callback, ms, ...args) => setTimeout(callback,
      process.env.SEND_MODE && [15000, 30000].includes(ms) ? Number(process.env.SEND_TIMEOUT_MS) : ms,
      ...args);
    cp.execFile = (node, args, options, done) => process.env.SEND_MODE
      ? execFile(node, [process.env.FAKE_SEND, ...args.slice(1)], {
          ...options,
          ...(options.timeout && { timeout: Number(process.env.SEND_TIMEOUT_MS) }),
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
        const { c4HostRoutes, sendComponentOwnerNotice } = await load('cli/lib/sandbox/c4-host-routes.js');
        const route = c4HostRoutes(process.env.ZYLOS_DIR, {
          notifyOwner: sendComponentOwnerNotice,
        }).get('/c4/' + action);
        const dispatch = await route({ component: 'sample', data, admit() {} });
        const log = console.error;
        console.error = () => {};
        try {
          await dispatch({});
          return { status: 200, ok: true };
        } catch (error) {
          if (!error.status) throw error;
          return { status: error.status, code: error.code };
        } finally {
          console.error = log;
        }
      }
      fs.appendFileSync(process.env.CAPTURE, JSON.stringify([action, data]) + '\\n');
      return JSON.parse(process.env.RESPONSE);
    }
  `);
  function runScript(script, input, { args = [], ...env } = {}) {
    const result = spawnSync(process.execPath, ['--import', preload, script, ...args], {
      input, encoding: 'utf8', timeout: 10000,
      env: { HOME: root, ZYLOS_DIR: root, ZYLOS_PACKAGE_ROOT: repo, ZYLOS_COMPONENT: 'sample',
        CAPTURE: capture, PIPE_HOLDER_PID: pipeHolderPid, FAKE_SEND: fakeSend, SEND_TIMEOUT_MS: '750',
        RESPONSE: '{"status":200,"ok":true}', ...env },
    });
    assert.ifError(result.error);
    return result;
  }
  function run(side, input, options) {
    const dir = side === 'host' ? path.join(repo, 'skills/comm-bridge/scripts') : path.join(root, scripts);
    const result = runScript(path.join(dir, 'c4-owner-notice.js'), input, options);
    assert.equal(result.stdout, '');
    assert.equal(result.status, result.stderr ? 1 : 0, result.stderr);
    return result.stderr.trim();
  }
  return { root, run, runScript, calls: () => fs.existsSync(capture) ? fs.readFileSync(capture, 'utf8').trim().split('\n').map(JSON.parse) : [] };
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
    ['handled-timeout', 'OWNER_NOTICE_SEND_UNKNOWN', [['test-channel', 'owner']]],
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

test('an owner notice returns by its deadline when a channel subprocess holds the output pipes', t => {
  const { root, run, calls } = fixture(t);
  fs.writeFileSync(path.join(root, '.zylos/config.json'), '{"alert_target":"test-channel:owner"}');
  const started = performance.now();
  assert.equal(run('host', 'notice', { SEND_MODE: 'inherited-pipes' }), 'OWNER_NOTICE_SEND_UNKNOWN');
  assert.ok(performance.now() - started < 3000, 'The sender waited for the channel subprocess to exit');
  assert.deepEqual(calls(), [[['test-channel', 'owner'], 'Component notice from sample\nnotice\n']]);
});

test('the default upgrade failure sender asks the agent to suppress a second notice after a timeout', t => {
  const { root, runScript, calls } = fixture(t);
  fs.writeFileSync(path.join(root, '.zylos/config.json'), '{"alert_target":"test-channel:owner","ops_alerts_to_target":true}');
  const script = fileURLToPath(new URL('./fixtures/upgrade-owner-notice.mjs', import.meta.url));
  const result = runScript(script, '', { SEND_MODE: 'timeout' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Delivery is unconfirmed\.\nDo not repeat this notice to the owner unless asked\./);
  assert.deepEqual(calls().map(([target]) => target), [['test-channel', 'owner']]);
});

test('the default upgrade success sender asks the agent to suppress a second notice after a timeout', t => {
  const { root, runScript, calls } = fixture(t);
  fs.writeFileSync(path.join(root, '.zylos/config.json'), '{"alert_target":"test-channel:owner","ops_alerts_to_target":true}');
  const script = fileURLToPath(new URL('./fixtures/upgrade-owner-notice.mjs', import.meta.url));
  const result = runScript(script, '', { args: ['success'], SEND_MODE: 'timeout' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /delivery is unconfirmed\. Do not repeat this notice to the owner unless asked\./);
  assert.doesNotMatch(result.stdout, /Tell the owner/);
  assert.deepEqual(calls().map(([target]) => target), [['test-channel', 'owner']]);
});

test('the default upgrade success sender asks the agent to tell the owner after delivery fails', t => {
  const { root, runScript, calls } = fixture(t);
  fs.writeFileSync(path.join(root, '.zylos/config.json'), '{"alert_target":"test-channel:owner","ops_alerts_to_target":true}');
  const script = fileURLToPath(new URL('./fixtures/upgrade-owner-notice.mjs', import.meta.url));
  const result = runScript(script, '', { args: ['success'], SEND_MODE: 'fail-all' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Owner notification failed\. Tell the owner about this upgrade\./);
  assert.deepEqual(calls().map(([target]) => target), [['test-channel', 'owner'], ['dashboard', 'origin']]);

  fs.writeFileSync(path.join(root, '.zylos/config.json'), '{"alert_target":"test-channel:owner"}');
  for (const args of [[], ['success']]) {
    const skipped = runScript(script, '', { args });
    assert.equal(skipped.status, 0, skipped.stderr);
    assert.match(skipped.stdout, /Operational notifications are disabled\. The owner was not notified\./);
    assert.doesNotMatch(skipped.stdout, /was notified|Tell the owner/i);
    assert.deepEqual(calls().map(([target]) => target), [['test-channel', 'owner'], ['dashboard', 'origin']]);
  }
});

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
