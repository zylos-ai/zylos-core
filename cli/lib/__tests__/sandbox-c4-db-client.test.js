import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runDb } from '../sandbox/c4-client/c4-db-client.mjs';
import { componentMountArgs } from '../sandbox/mounts.js';

const hostDb = fileURLToPath(new URL('../../../skills/comm-bridge/scripts/c4-db.js', import.meta.url));

async function run(argv, response = { status: 200, exitCode: 0, stdout: 'fixture:dm-1\n', stderr: '' }) {
  const calls = [];
  const out = [];
  const err = [];
  const code = await runDb(argv, {
    call: async (action, data) => { calls.push([action, data]); return response; },
    stdout: text => out.push(text), stderr: text => err.push(text),
  });
  return { code, calls, stdout: out.join(''), stderr: err.join('') };
}

test('sandbox c4-db forwards own lookups in host form and replays the host output', async () => {
  for (const [argv, args] of [
    [['namespace', 'get', 'fixture'], ['namespace', 'get', 'fixture']],
    [['namespace', 'ensure', '--json', 'fixture'], ['namespace', 'ensure', 'fixture', '--json']],
    [['session-group', 'fixture'], ['session-group', 'fixture']],
    [['session-group', '--json', 'fixture', '--session-group', 'dm-1'], ['session-group', 'fixture', '--session-group', 'dm-1', '--json']],
  ]) {
    const result = await run(argv);
    assert.deepEqual(result, { code: 0, calls: [['db', { args }]], stdout: 'fixture:dm-1\n', stderr: '' }, argv.join(' '));
  }
  const failed = await run(['session-group', 'fixture'],
    { status: 200, exitCode: 1, stdout: '', stderr: 'Error [SESSION_GROUP_NOT_FOUND]: Component has no namespace\n' });
  assert.deepEqual({ ...failed, calls: undefined }, {
    code: 1, calls: undefined, stdout: '', stderr: 'Error [SESSION_GROUP_NOT_FOUND]: Component has no namespace\n',
  });
});

test('sandbox c4-db rejects every other command and option without calling the host', async () => {
  for (const [argv, message] of [
    [['groups'], 'groups is not available in a component sandbox'],
    [['recent'], 'recent is not available in a component sandbox'],
    [['insert', 'in', 'fixture', 'x', 'y'], 'insert is not available in a component sandbox'],
    [['namespace', 'register', 'fixture', 'other'], 'namespace register is not available in a component sandbox'],
    [['namespace', 'list'], 'namespace get|ensure <component>'],
    [['namespace', 'get'], 'namespace get|ensure <component>'],
    [['namespace', 'get', 'fixture', 'other'], 'namespace get|ensure <component>'],
    [['namespace', 'get', 'fixture', '--session-group', 'dm-1'], 'Unknown option --session-group'],
    [['session-group'], 'session-group requires a component'],
    [['session-group', 'fixture', '--group', 'dm-1'], 'Unknown option --group'],
    [['session-group', 'fixture', '--', 'other'], 'Unknown option --'],
    [['session-group', 'fixture', '--session-group'], 'Missing value for --session-group'],
    [['session-group', 'fixture', '--session-group', 'a', '--session-group', 'b'], 'Duplicate option --session-group'],
    [['session-group', 'fixture', '--json', '--json'], 'Duplicate option --json'],
  ]) {
    const result = await run(argv);
    assert.equal(result.code, 1, argv.join(' '));
    assert.deepEqual(result.calls, [], argv.join(' '));
    const out = argv.includes('--json') ? JSON.parse(result.stdout).error : { code: /^Error \[(\w+)\]/.exec(result.stderr)?.[1] };
    assert.equal(out.code, 'INVALID_ARGS', argv.join(' '));
    assert.ok((result.stdout + result.stderr).includes(message), `${argv.join(' ')}: ${result.stderr}${result.stdout}`);
  }
});

test('sandbox c4-db reports gateway refusals like the host CLI reports errors', async () => {
  const denied = await run(['session-group', 'other'], { status: 403, code: 'CROSS_CHANNEL_FORBIDDEN' });
  assert.deepEqual({ code: denied.code, stdout: denied.stdout, stderr: denied.stderr }, {
    code: 1, stdout: '', stderr: 'Error [CROSS_CHANNEL_FORBIDDEN]: sandbox host request failed (403 CROSS_CHANNEL_FORBIDDEN)\n',
  });
  const unavailable = await run(['namespace', 'get', 'fixture', '--json'], { status: 502, code: 'SANDBOX_GATEWAY_UNAVAILABLE' });
  assert.equal(unavailable.code, 1);
  assert.deepEqual(JSON.parse(unavailable.stdout), { ok: false, error: {
    code: 'SANDBOX_GATEWAY_UNAVAILABLE', message: 'sandbox host request failed (502 SANDBOX_GATEWAY_UNAVAILABLE)', persisted: null,
  } });
});

test('shared argument errors read the same as the host CLI', async () => {
  for (const argv of [
    ['session-group', 'fixture', '--session-group'],
    ['session-group', 'fixture', '--json', '--json'],
    ['session-group', 'fixture', '--unknown', '--json'],
    ['session-group'],
  ]) {
    const host = spawnSync(process.execPath, [hostDb, ...argv], { encoding: 'utf8', timeout: 10000 });
    assert.ifError(host.error);
    const sandbox = await run(argv);
    assert.equal(sandbox.code, host.status, argv.join(' '));
    assert.equal(sandbox.stdout, host.stdout, argv.join(' '));
    assert.equal(sandbox.stderr, host.stderr, argv.join(' '));
  }
});

test('component sandboxes mount the c4-db client at the host script path', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zcd-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const dir of ['.claude/skills/fixture', 'components/fixture', 'sock']) fs.mkdirSync(path.join(root, dir), { recursive: true });
  const args = componentMountArgs(root, { name: 'fixture', mount: { extraReadOnly: [], extraReadWrite: [] } }, path.join(root, 'sock'));
  const binds = new Map(args.flatMap((arg, index) => arg === '--ro-bind' ? [[args[index + 2], args[index + 1]]] : []));
  const scripts = '/zylos/.claude/skills/comm-bridge/scripts/';
  const client = fileURLToPath(new URL('../sandbox/c4-client/', import.meta.url));
  for (const [target, source] of [['c4-db.js', 'c4-db.mjs'], ['c4-db-client.mjs', 'c4-db-client.mjs'], ['c4-client.mjs', 'c4-client.mjs']]) {
    assert.equal(binds.get(scripts + target), path.join(client, source), target);
  }
});
