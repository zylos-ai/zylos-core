import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { jsonResponse } from '../src/lib/http.js';
import { submitGroupStart } from '../../../cli/lib/group-start.js';
import { createGroupActions, CREDENTIAL_START_ERRORS, projectCredentialStart } from '../src/lib/workbench/group-actions.js';
import * as sessionNudge from '../../../cli/lib/session-nudge.js';
import * as groupStop from '../../../cli/lib/group-stop.js';

function fixture({ results = [{ ok: true, data: { id: 1 } }], mode = 'multi', reply = { kind: 'accepted', reply: { result: 'accepted' } }, completion = 'accepted', coreRoot, start } = {}) {
  let clock = 1000;
  const calls = [], sleeps = [], submissions = [], lookups = [], origin = [], interrupts = [], starts = [];
  const config = { zylosDir: '/isolated/instance', extra: 'retained' };
  const action = createGroupActions({ zylosDir: config.zylosDir, config,
    env: { HOME: '/isolated/home', ZYLOS_SESSION_GROUP: 'wrong-group', RETAIN: 'yes' },
    now: () => clock, uuid: () => 'request-fixture', onInterrupt: record => interrupts.push(record),
    sleep: async ms => { sleeps.push(ms); clock += ms; },
    handleCoreAction: async (...args) => { origin.push(args); return { ok: true, messageKey: 'existing_core_reply' }; },
    loadCancellationStore: async () => ({
      observeCurrentInterruptTarget: async sessionGroup => ({
        runId: 'current-run', sessionId: 'current-session', targetBinding: { sessionGroup }, busy: false,
      }),
      queueBoundInterrupt: () => ({ id: 1 }),
    }),
    loadCoreModule: async name => {
      if (name === 'config.js') return { readSessionMode: () => ({ mode }), ZYLOS_DIR: coreRoot };
      if (name === 'session-nudge.js') return sessionNudge;
      if (name === 'group-stop.js') return groupStop;
      if (name === 'group-start.js' && start) return { submitGroupStart: async (body, options) => { starts.push(body); return start(body, options); } };
      assert.equal(name, 'am-sock-client.js');
      return { submit: async (...args) => { submissions.push(args); return reply; },
        lookupRestartRequest: async (...args) => { lookups.push(args); return completion; } };
    },
    execute: async (file, argv, options) => {
      calls.push({ file, argv, options, at: clock });
      const result = results[calls.length - 1] ?? results[results.length - 1];
      if (result instanceof Error) throw result;
      return { stdout: typeof result === 'string' ? result : JSON.stringify(result) };
    } });
  return { action, calls, sleeps, submissions, lookups, origin, config, interrupts, starts };
}
const target = { runId: 'snapshot-run', sessionId: 'snapshot-session' };

test('ordinary Origin interrupt delegates null and array bodies to the existing Core handler', async () => {
  const f = fixture();
  for (const body of [null, []]) {
    assert.equal((await f.action('origin', 'interrupt', body)).messageKey, 'existing_core_reply');
    assert.deepEqual(f.origin.at(-1), ['interrupt', body, f.config]);
    await assert.rejects(f.action('telegram:selected', 'interrupt', body), { code: 'INVALID_ARGUMENT', statusCode: 400 });
  }
});

test('ordinary group interrupt binds the current run from the URL group', async () => {
  const f = fixture();
  const result = await f.action('telegram:selected', 'interrupt', {
    sessionGroup: 'telegram:foreign', runId: 'private-selected-run', sessionId: 'private-selected-session',
  });
  assert.equal(result.controlId, 1);
  assert.equal(f.origin.length, 0);
  assert.equal(f.calls.length, 0);
  assert.deepEqual(f.interrupts.map(record => [record.sessionGroup, record.runId, record.sessionId]),
    [['telegram:selected', 'current-run', 'current-session']]);
});

for (const reply of [
  { kind: 'accepted', reply: { result: 'accepted' } },
  { kind: 'accepted', reply: { result: 'already_stopped' } },
  { kind: 'rejected', reply: { result: 'stale_target', currentRunId: 'current-run' } },
  { kind: 'rejected', reply: { result: 'rejected', reason: 'identity_unavailable' } },
]) test(`restart preserves ${reply.reply.result} and sends only the selected target`, async () => {
  const f = fixture({ reply }); const result = await f.action('telegram:A', 'restart', target);
  assert.equal(result.submission, reply.kind); assert.equal(result.result, reply.reply.result);
  assert.equal(result.currentRunId, reply.reply.currentRunId); assert.equal(result.reason, reply.reply.reason);
  assert.equal(f.submissions.length, 1); assert.equal(f.lookups.length, 0); assert.equal(f.calls.length, 0);
  assert.deepEqual(f.submissions[0][0], { version: 1, type: 'manual_restart', requestId: 'request-fixture',
    sessionGroup: 'telegram:A', expectedRunId: target.runId, expectedSessionId: target.sessionId });
  assert.deepEqual(f.submissions[0][1], { deadlineAt: 11000, socketPath: '/isolated/instance/activity-monitor/am.sock' });
});

test('an instance root mismatch is definitely not submitted and never contacts the supervisor', async () => {
  const f = fixture({ coreRoot: '/isolated/another-instance' });
  const result = await f.action('telegram:A', 'restart', target);
  assert.equal(result.ok, false);
  assert.equal(result.submission, 'not_submitted');
  assert.notEqual(result.unknown, true);
  assert.equal(result.error.code, 'INSTANCE_ROOT_MISMATCH');
  assert.equal(f.submissions.length, 0);
  assert.equal(f.lookups.length, 0);
});

test('stop submits once without a run snapshot or exit polling', async () => {
  const fixtureReply = { ok: true, result: 'accepted', runId: 'run-to-stop' };
  const f = fixture({ reply: { kind: 'accepted', sent: true, reply: fixtureReply } });
  assert.deepEqual(await f.action('telegram:A', 'stop', { interrupt: true }),
    { ...fixtureReply, submission: 'accepted', requestId: 'stop-request-fixture' });
  assert.deepEqual(f.submissions, [[{ version: 1, type: 'stop_group', requestId: 'stop-request-fixture',
    sessionGroup: 'telegram:A', interrupt: true }, { deadlineAt: 11000, socketPath: '/isolated/instance/activity-monitor/am.sock' }]]);
  assert.deepEqual(f.sleeps, []);
  assert.deepEqual(f.lookups, []);
});

test('stop rejects Origin, single mode and malformed options before submission', async () => {
  const f = fixture();
  await assert.rejects(f.action('origin', 'stop'), { code: 'SESSION_GROUP_INVALID' });
  for (const body of [null, [], { interrupt: 'true' }, { runId: 'unsolicited-run' }]) {
    await assert.rejects(f.action('telegram:A', 'stop', body), { code: 'INVALID_ARGUMENT' });
  }
  const single = fixture({ mode: 'single' });
  await assert.rejects(single.action('telegram:A', 'stop'), { code: 'not_multi', statusCode: 409 });
  assert.deepEqual(f.submissions, []);
  assert.deepEqual(single.submissions, []);
});

test('stop preserves supervisor outcomes and uncertain submissions', async () => {
  for (const [reply, expected] of [
    [{ kind: 'accepted', reply: { result: 'not_running' } }, { ok: true, result: 'not_running', submission: 'accepted' }],
    [{ kind: 'rejected', reply: { result: 'rejected', reason: 'other_fence' } },
      { ok: false, result: 'rejected', reason: 'other_fence', submission: 'rejected' }],
    [{ kind: 'no_reply', sent: true }, { ok: false, unknown: true, submission: 'unknown', error: 'no_reply' }],
  ]) {
    const f = fixture({ reply });
    assert.deepEqual(await f.action('telegram:A', 'stop'), { ...expected, requestId: 'stop-request-fixture' });
    assert.equal(f.submissions.length, 1);
  }
});

// A standalone start may name a credential; Core decides whether it exists and fits the engine.
const SENTINEL = 'CORE-TEXT-SENTINEL-4e2a';
const WORDING = CREDENTIAL_START_ERRORS;
const accepted = { kind: 'accepted', requestId: 'start-1', sent: true,
  reply: { ok: true, result: 'accepted', runId: 'run-9', detail: SENTINEL, credentialPath: `/home/${SENTINEL}` } };

test('a start naming a credential hands it to Core and returns only the known result fields', async () => {
  const f = fixture({ start: async () => accepted });
  const result = await f.action('telegram:A', 'start', { runtime: 'codex', credential: 'abcdefghijkl' });
  assert.deepEqual(f.starts, [{ runtime: 'codex', credential: 'abcdefghijkl', sessionGroup: 'telegram:A' }]);
  assert.deepEqual(result, { ok: true, submission: 'accepted', requestId: 'start-1', result: 'accepted', runId: 'run-9' });
});

test('a credential start still tells a running or queued group from a started one', async () => {
  for (const reply of [{ ok: true, result: 'already_running', runId: 'run-3', evictExempt: true, detail: SENTINEL },
    { ok: true, result: 'no_capacity' }]) {
    const f = fixture({ start: async () => ({ kind: 'accepted', requestId: 'start-4', sent: true, reply }) });
    const result = await f.action('telegram:A', 'start', { credential: 'abcdefghijkl' });
    const { detail: _detail, ok: _ok, ...kept } = reply;
    assert.deepEqual(result, { ok: true, submission: 'accepted', requestId: 'start-4', ...kept }, reply.result);
  }
});

test('a start without a credential hands Core no credential key and keeps its existing result', async () => {
  const f = fixture({ start: async () => accepted });
  const result = await f.action('telegram:A', 'start', { runtime: 'codex' });
  assert.deepEqual(f.starts, [{ runtime: 'codex', sessionGroup: 'telegram:A' }]);
  assert.deepEqual(result, { ...accepted.reply, ok: true, requestId: 'start-1', submission: 'accepted' });
});

for (const code of ['CREDENTIAL_NOT_FOUND']) {
  test(`Core refusing the credential with ${code} keeps the code with fixed wording`, async () => {
    const f = fixture({ start: async () => ({ kind: 'rejected', requestId: 'start-2', sent: true,
      reply: { ok: false, result: 'rejected', error: { code, message: SENTINEL, credential: SENTINEL } } }) });
    const result = await f.action('telegram:A', 'start', { credential: 'abcdefghijkl' });
    assert.deepEqual(result.error, { code, message: WORDING[code] });
    assert.equal(JSON.stringify(result).includes(SENTINEL), false);
    assert.deepEqual(Object.keys(result).sort(), ['error', 'ok', 'requestId', 'result', 'submission', 'unknown']);
    assert.deepEqual([result.ok, result.submission, result.unknown, result.result], [false, 'rejected', false, 'rejected']);
  });
}

test('a supervisor refusal keeps its reason or entry code as the code, so the status matches a start without a credential', async () => {
  for (const reason of ['start_config_conflict', 'fence_conflict', 'requests_unreadable', 'CREDENTIAL_NOT_FOUND', 'CREDENTIAL_OVERRIDDEN']) {
    const f = fixture({ start: async () => ({ kind: 'rejected', requestId: 'start-5', sent: true,
      reply: { ok: false, result: 'rejected', reason } }) });
    const result = await f.action('telegram:A', 'start', { credential: 'abcdefghijkl' });
    assert.deepEqual([result.reason, result.error.code], [reason, reason], reason);
  }
  // The supervisor's entry refuses with a code only, before it reads the request.
  for (const code of ['entry_not_open', 'invalid_request']) {
    const closed = fixture({ start: async () => ({ kind: 'rejected', requestId: 'start-7', sent: true,
      reply: { ok: false, code } }) });
    assert.equal((await closed.action('telegram:A', 'start', { credential: 'abcdefghijkl' })).error.code, code);
  }
  const f = fixture({ start: async () => ({ kind: 'rejected', requestId: 'start-6', sent: true,
    reply: { ok: false, result: 'rejected', reason: SENTINEL } }) });
  const result = await f.action('telegram:A', 'start', { credential: 'abcdefghijkl' });
  assert.deepEqual([Object.hasOwn(result, 'reason'), result.error.code], [false, 'GROUP_START_FAILED']);
  assert.equal(JSON.stringify(result).includes(SENTINEL), false);
});

// Run when the credential start projection or Core's upgrade refusal changes. Core's own start entry point refuses
// a start during an upgrade; naming a credential must not change the status, the code or the details.
test('an upgrade refuses a start with or without a credential alike', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'upgrade-start-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const requests = path.join(dir, 'activity-monitor', 'restart-requests.json');
  const states = {
    install: () => fs.mkdirSync(path.join(dir, '.zylos', 'upgrade', 'active.json'), { recursive: true }),
    restart: () => {
      fs.rmSync(path.join(dir, '.zylos'), { recursive: true });
      fs.mkdirSync(path.dirname(requests), { recursive: true });
      fs.writeFileSync(requests, JSON.stringify([{ requestId: 'upgrade-1', reason: 'upgrade', acceptedAt: 1, runIds: ['run-a', 'run-b'] }]));
    },
    unreadable: () => fs.writeFileSync(requests, '{'),
  };
  const seen = [];
  for (const [state, arrange] of Object.entries(states)) {
    arrange();
    const f = fixture({ start: (body, options) => submitGroupStart(body, { ...options, zylosDir: dir }) });
    const answer = async body => {
      const { status, body: { error: { message, ...error } } } = jsonResponse(200, await f.action('telegram:A', 'start', body), { write: true, command: true });
      return { status, error };
    };
    const plain = await answer({ runtime: 'codex' });
    assert.deepEqual(await answer({ runtime: 'codex', credential: 'abcdefghijkl' }), plain, state);
    seen.push([plain.status, plain.error]);
  }
  assert.deepEqual(seen, [
    [409, { code: 'UPGRADE_IN_PROGRESS', persisted: [], phase: 'install' }],
    [409, { code: 'UPGRADE_IN_PROGRESS', persisted: [], phase: 'restart', waiting: 2 }],
    [503, { code: 'UPGRADE_STATE_UNREADABLE', persisted: [] }],
  ]);
});

test('a failed credential start keeps only valid diagnostics and never Core wording', async () => {
  const thrown = Object.assign(new Error(SENTINEL), { code: 'CONFIG_LOCK_TIMEOUT', persisted: false, phase: 'prepare', waiting: true });
  const f = fixture({ start: async () => { throw thrown; } });
  assert.deepEqual(await f.action('telegram:A', 'start', { credential: 'abcdefghijkl' }), {
    ok: false, submission: 'not_submitted', unknown: false, requestId: null,
    error: { code: 'GROUP_START_FAILED', message: WORDING.GROUP_START_FAILED, persisted: false, phase: 'prepare', waiting: true } });
  const odd = Object.assign(new Error(SENTINEL), { code: `X_${SENTINEL}`, persisted: 'yes', phase: `Phase ${SENTINEL}`, waiting: 'no' });
  const g = fixture({ start: async () => { throw odd; } });
  const result = await g.action('telegram:A', 'start', { credential: 'abcdefghijkl' });
  assert.deepEqual(result.error, { code: 'GROUP_START_FAILED', message: WORDING.GROUP_START_FAILED });
});

test('a credential start whose request was lost keeps the transport result, as a start without a credential does', async () => {
  for (const [kind, sent] of [['no_reply', true], ['timeout', true], ['deadline_exceeded', true], ['invalid_reply', true],
    ['connect_failed', false], ['deadline_exceeded', false]]) {
    const f = fixture({ start: async () => ({ kind, requestId: 'start-3', sent }) });
    const plain = await f.action('telegram:A', 'start', {});
    const named = await f.action('telegram:A', 'start', { credential: 'abcdefghijkl' });
    assert.deepEqual(named, { ok: false, submission: plain.submission, unknown: plain.unknown, requestId: 'start-3',
      error: { code: plain.error, message: WORDING[kind] } }, `${kind} sent=${sent}`);
  }
});

test('the credential start projection rebuilds the result from known fields only', () => {
  assert.deepEqual(projectCredentialStart({ ok: true, submission: 'accepted', requestId: 7, extra: SENTINEL,
    result: SENTINEL, runId: `run ${SENTINEL}`, evictExempt: 'yes' }), { ok: true, submission: 'accepted', requestId: null });
  assert.deepEqual(projectCredentialStart({ ok: true, submission: 'weird' }).submission, 'unknown');
  assert.deepEqual(projectCredentialStart({ ok: false, submission: 'rejected', error: { code: 'START_ADMISSION_CLOSED', persisted: null } }).error,
    { code: 'START_ADMISSION_CLOSED', message: WORDING.START_ADMISSION_CLOSED, persisted: null });
  assert.deepEqual(projectCredentialStart(null), { ok: false, submission: 'unknown', unknown: false, requestId: null,
    error: { code: 'GROUP_START_FAILED', message: WORDING.GROUP_START_FAILED } });
});
