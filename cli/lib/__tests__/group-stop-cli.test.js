import assert from 'node:assert/strict';
import test from 'node:test';
import { parseGroupStopArgs, runGroupStopCli } from '../group-stop-cli.js';
import { submit, validateReply } from '../am-sock-client.js';

const sessionGroup = 'telegram:a';
const args = ['--group', sessionGroup];
const runId = 'target-run';
const accepted = { kind: 'accepted', reply: { result: 'accepted', runId } };

async function run(extra = [], { response = accepted, observe = () => ({}) } = {}) {
  let clock = 1000, stdout = '';
  const requests = [], sleeps = [];
  const exitCode = await runGroupStopCli([...args, ...extra], {
    io: { stdout: { write: line => { stdout += line; } } },
    submit: async (...params) => { requests.push(params); return response; },
    db: {
      listRunEndings: groups => { assert.deepEqual(groups, [sessionGroup]); return observe(clock).endings ?? []; },
      listSlotOccupancy: () => observe(clock).slots ?? [],
    },
    now: () => clock,
    sleep: async ms => { sleeps.push(ms); clock += ms; },
  });
  assert.equal(stdout.split('\n').length, 2);
  return { exitCode, output: JSON.parse(stdout), requests, sleeps };
}

test('group stop arguments require a non-Origin group and a timeout in range', async () => {
  assert.deepEqual(parseGroupStopArgs(args), { sessionGroup, interrupt: false, timeoutSeconds: 300 });
  for (const value of ['1', '600']) {
    assert.deepEqual(parseGroupStopArgs([...args, '--timeout', value, '--interrupt']),
      { sessionGroup, interrupt: true, timeoutSeconds: Number(value) });
  }
  for (const invalid of [[], ['--group'], ['--group', '../x'], [...args, '--yes'], [...args, ...args],
    [...args, '--interrupt', '--interrupt'], [...args, '--timeout', '1', '--timeout', '2'],
    ...['0', '601', '1.5', '1e2'].map(value => [...args, '--timeout', value])]) {
    assert.throws(() => parseGroupStopArgs(invalid));
  }
  const f = await runGroupStopCli(['--group', 'origin'], {
    io: { stdout: { write: line => assert.equal(JSON.parse(line).code, 'origin_forbidden') } },
    submit: () => assert.fail('Origin must never reach the supervisor'),
  });
  assert.equal(f, 1);
});

test('stop waits for both the target ending and removal of its running slot', async () => {
  const f = await run(['--interrupt'], { observe: clock => ({
    endings: clock >= 1250 ? [{ runId }] : [{ runId: 'unrelated-ending' }],
    slots: [{ sessionGroup, state: 'running', runId: clock >= 1500 ? 'new-run' : runId }],
  }) });
  assert.equal(f.exitCode, 0);
  assert.deepEqual(f.output, { result: 'stopped', sessionGroup, runId });
  assert.deepEqual(f.sleeps, [250, 250]);
  assert.equal(f.requests.length, 1);
  const [[request, options]] = f.requests;
  assert.deepEqual(request, { version: 1, type: 'stop_group', requestId: request.requestId, sessionGroup, interrupt: true });
  assert.match(request.requestId, /^stop-/);
  assert.equal(options.deadlineAt, 301000);
});

test('stop reports an absent run, timeout and rejection with distinct exit codes', async () => {
  const absent = await run([], { response: { kind: 'accepted', reply: { result: 'not_running' } } });
  assert.equal(absent.exitCode, 6);
  assert.deepEqual(absent.output, { result: 'not_running', sessionGroup });
  const timeout = await run(['--timeout', '1']);
  assert.equal(timeout.exitCode, 5);
  assert.equal(timeout.output.result, 'timeout');
  assert.equal(timeout.output.message,
    'The original run was not confirmed to have exited before the deadline. The stop request may still be waiting or may have been cancelled. You can retry with --interrupt');
  assert.deepEqual(timeout.sleeps, [250, 250, 250, 250]);
  const rejected = await run([], { response: { kind: 'rejected', reply: { reason: 'manual_restart_pending' } } });
  assert.equal(rejected.exitCode, 1);
  assert.equal(rejected.output.code, 'manual_restart_pending');
  const unknown = await run([], { response: { kind: 'no_reply', sent: true } });
  assert.equal(unknown.exitCode, 1);
  assert.match(unknown.output.message, /may still stop/);
  const old = await run([], { response: { kind: 'rejected', reply: { code: 'invalid_request' } } });
  assert.equal(old.output.code, 'invalid_request');
  assert.match(old.output.message, /Restart the supervisor/);
});

test('stop socket protocol requires a boolean interrupt and binds acceptance to a run', () => {
  const request = { version: 1, type: 'stop_group', requestId: 'stop-1', sessionGroup };
  const validate = reply => validateReply(request, { ...request, ...reply });
  assert.throws(() => submit({ ...request, interrupt: 'true' }), /Invalid stop interrupt option/);
  for (const result of ['accepted', 'already_accepted']) {
    assert.equal(validate({ ok: true, result, runId }), true);
    assert.equal(validate({ ok: true, result }), false);
  }
  assert.equal(validate({ ok: true, result: 'not_running' }), true);
  assert.equal(validate({ ok: true, result: 'not_running', runId }), false);
  assert.equal(validate({ ok: false, result: 'rejected', reason: 'other_fence' }), true);
});
