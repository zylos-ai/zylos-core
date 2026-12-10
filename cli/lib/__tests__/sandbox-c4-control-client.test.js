import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runControl } from '../sandbox/c4-client/c4-control-client.mjs';
import { componentMountArgs } from '../sandbox/mounts.js';

const hostControl = fileURLToPath(new URL('../../../skills/comm-bridge/scripts/c4-control.js', import.meta.url));
const base = ['enqueue', '--content', 'Component maintenance is complete.', '--group', 'fixture:group', '--no-ack-suffix'];

async function run(argv, response = { status: 200, exitCode: 0, stdout: '{"ok":true,"id":7}\n', stderr: '' }) {
  const calls = [];
  const out = [];
  const err = [];
  const code = await runControl(argv, {
    call: async (action, data) => { calls.push([action, data]); return response; },
    stdout: text => out.push(text), stderr: text => err.push(text),
  });
  return { code, calls, stdout: out.join(''), stderr: err.join('') };
}

test('sandbox control enqueues a plain notice through the host gateway', async () => {
  const result = await run([...base, '--priority', '2']);
  assert.deepEqual(result, {
    code: 0,
    calls: [['control', { action: 'enqueue', group: 'fixture:group', content: 'Component maintenance is complete.', noAckSuffix: true }]],
    stdout: 'OK: enqueued control 7\n', stderr: '',
  });
  const json = await run([...base, '--json']);
  assert.equal(json.code, 0);
  assert.deepEqual(JSON.parse(json.stdout), { ok: true, data: { id: 7 } });
});

test('sandbox control passes the caller\'s acknowledgment choice to the gateway', async () => {
  const plain = base.slice(0, -1);
  const notice = { action: 'enqueue', group: 'fixture:group', content: 'Component maintenance is complete.' };
  for (const [argv, extra] of [
    [base, { noAckSuffix: true }],
    [[...plain, '--ack-deadline', '1'], { ackDeadline: 1 }],
    [[...plain, '--ack-deadline', '3600'], { ackDeadline: 3600 }],
    [[...base, '--ack-deadline', '60'], { noAckSuffix: true, ackDeadline: 60 }],
    // Neither: the host decides, exactly as for the host CLI (a targeted acknowledged control needs a deadline).
    [plain, {}],
  ]) {
    const result = await run(argv);
    assert.equal(result.code, 0, argv.join(' '));
    assert.deepEqual(result.calls, [['control', { ...notice, ...extra }]], argv.join(' '));
  }
  const missing = await run(plain, { status: 200, exitCode: 1, stdout: '', stderr: '[C4] ACK_DEADLINE_REQUIRED\n' });
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /^Error \[ACK_DEADLINE_REQUIRED\]: /);
});

test('sandbox control rejects what the gateway cannot honor without calling the host', async () => {
  const rejected = [
    [['get', '--id', '1'], 'get is not available in a component sandbox'],
    [['ack', '--id', '1'], 'ack is not available in a component sandbox'],
    [['expire', '--id', '1'], 'expire is not available in a component sandbox'],
    [['status'], 'unknown command: status'],
    [[...base, '--ack-deadline', '3601'], '--ack-deadline is limited to 3600 seconds'],
    [[...base, '--ack-deadline', '0'], '--ack-deadline must be a positive integer (seconds)'],
    [[...base, '--ack-deadline', '1.5'], '--ack-deadline must be a positive integer (seconds)'],
    [[...base, '--available-in', '5'], '--available-in is not available'],
    [[...base, '--target-run', 'r1'], '--target-run is not available'],
    [[...base, '--expected-runtime', 'claude'], '--expected-runtime is not available'],
    [[...base, '--expected-session', 's1'], '--expected-session is not available'],
    [[...base, '--block-queue-until-idle'], '--block-queue-until-idle is not available'],
    [[...base, '--require-idle'], '--require-idle is not available'],
    [[...base, '--bypass-state'], '--bypass-state is not available'],
    [['enqueue', '--content', 'x', '--no-ack-suffix'], '--group is required'],
    [['enqueue', '--group', 'fixture:group', '--no-ack-suffix'], '--content is required'],
    [[...base, '--priority', '-1'], '--priority must be an integer >= 0'],
    [[...base, '--priority', '1.5'], '--priority must be an integer >= 0'],
    [[...base, '--group', 'fixture:other'], 'invalid or duplicate option: --group'],
    [[...base, '--unknown'], 'invalid or duplicate option: --unknown'],
    [['enqueue', '--content', '--group', 'fixture:group', '--no-ack-suffix'], 'missing value for --content'],
  ];
  for (const [argv, message] of rejected) {
    const result = await run(argv);
    assert.equal(result.code, 1, argv.join(' '));
    assert.deepEqual(result.calls, [], argv.join(' '));
    assert.equal(result.stdout, '', argv.join(' '));
    assert.match(result.stderr, /^Error \[INVALID_ARGS\]: /, argv.join(' '));
    assert.ok(result.stderr.includes(message), `${argv.join(' ')}: ${result.stderr}`);
  }
  const json = await run([...base, '--bypass-state', '--json']);
  assert.deepEqual(json.calls, []);
  assert.deepEqual(JSON.parse(json.stdout), { ok: false, error: {
    code: 'INVALID_ARGS', message: '--bypass-state is not available in a component sandbox', persisted: [],
  } });
});

test('sandbox control reports gateway refusals and failures like the host CLI', async () => {
  const denied = await run(base, { status: 403, code: 'CROSS_CHANNEL_FORBIDDEN' });
  assert.equal(denied.code, 1);
  assert.equal(denied.stderr, 'Error [CROSS_CHANNEL_FORBIDDEN]: sandbox host request failed (403 CROSS_CHANNEL_FORBIDDEN)\n');
  const deniedJson = await run([...base, '--json'], { status: 403, code: 'CONTROL_ACTION_FORBIDDEN' });
  assert.deepEqual(JSON.parse(deniedJson.stdout).error, {
    code: 'CONTROL_ACTION_FORBIDDEN', message: 'sandbox host request failed (403 CONTROL_ACTION_FORBIDDEN)', persisted: [],
  });
  const unavailable = await run([...base, '--json'], { status: 502, code: 'SANDBOX_GATEWAY_UNAVAILABLE' });
  assert.equal(JSON.parse(unavailable.stdout).error.persisted, null);
  const worker = await run(base, { status: 200, exitCode: 1, stdout: '', stderr: '[C4] SANDBOX_RPC_FAILED\n' });
  assert.equal(worker.code, 1);
  assert.match(worker.stderr, /^Error \[SANDBOX_RPC_FAILED\]: /);
  const noId = await run(base, { status: 200, exitCode: 0, stdout: 'garbage', stderr: '' });
  assert.equal(noId.code, 1);
  assert.match(noId.stderr, /^Error \[SANDBOX_RPC_FAILED\]: sandbox host returned no control id/);
});

test('sandbox control help and empty argv follow the host exit codes', async () => {
  for (const [argv, code] of [[[], 1], [['--help'], 0], [['-h'], 0]]) {
    const result = await run(argv);
    assert.equal(result.code, code);
    assert.deepEqual(result.calls, []);
    assert.match(result.stderr, /^Usage: c4-control\.js enqueue/);
  }
});

test('shared argument errors read the same as the host CLI', async () => {
  for (const argv of [
    [...base, '--unknown'], [...base, '--json', '--unknown'],
    ['enqueue', '--content', '--group', 'fixture:group', '--no-ack-suffix'],
    [...base, '--priority', '-1'], [...base, '--ack-deadline', '0'],
  ]) {
    const host = spawnSync(process.execPath, [hostControl, ...argv], { encoding: 'utf8', timeout: 10000 });
    assert.ifError(host.error);
    const sandbox = await run(argv);
    assert.equal(sandbox.code, host.status, argv.join(' '));
    assert.equal(sandbox.stdout, host.stdout, argv.join(' '));
    assert.equal(sandbox.stderr, host.stderr, argv.join(' '));
  }
});

test('component sandboxes mount the control client beside send and receive', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zcc-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const dir of ['.claude/skills/fixture', 'components/fixture', 'sock']) fs.mkdirSync(path.join(root, dir), { recursive: true });
  const args = componentMountArgs(root, { name: 'fixture', mount: { extraReadOnly: [], extraReadWrite: [] } }, path.join(root, 'sock'));
  const binds = new Map(args.flatMap((arg, index) => arg === '--ro-bind' ? [[args[index + 2], args[index + 1]]] : []));
  const scripts = '/zylos/.claude/skills/comm-bridge/scripts/';
  const client = fileURLToPath(new URL('../sandbox/c4-client/', import.meta.url));
  for (const [target, source] of [['c4-control.js', 'c4-control.mjs'], ['c4-control-client.mjs', 'c4-control-client.mjs'],
    ['c4-client.mjs', 'c4-client.mjs'], ['c4-send.js', 'c4-send.mjs']]) {
    assert.equal(binds.get(scripts + target), path.join(client, source), target);
  }
});
