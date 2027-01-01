import test from 'node:test';
import assert from 'node:assert/strict';
import { routerFixture } from '../../../skills/comm-bridge/scripts/__tests__/helpers/router-fixture.js';
import { SupervisorLifecycle } from '../../../skills/activity-monitor/scripts/supervisor-lifecycle.js';
import { SupervisorAdmission } from '../../../skills/activity-monitor/scripts/supervisor-admission.js';
import fs from 'node:fs';
import path from 'node:path';
import { validateReply } from '../am-sock-client.js';
import { runGroupStartCli } from '../group-start-cli.js';
import { runGroupTtlExemptCli } from '../group-ttl-exempt-cli.js';

// Integration boundary: real CLI wait loop, supervisor start admission, Router activation and
// Store occupancy. Run for `zylos group start` changes; skip unrelated adapters and UI. The
// socket is replaced by a direct call that still checks each reply with the client validator.
// Memory SQLite and injected scene I/O create no tmux/socket/process/network resources.
async function fixture(t) {
  const f = routerFixture(t, { poolSize: () => 2, storeDependencies: { checkCredentialOverride() {} } });
  f.put('origin');
  await f.create().initialize(); await f.rounds(2);
  const lifecycle = new SupervisorLifecycle({ db: f.db,
    observeGroup: async group => f.scene.has(group) ? { ...f.scene.get(group), sessionGroup: group } : { present: false } }, { now: f.now });
  f.requests = [];
  f.submit = async request => {
    f.requests.push(request);
    const reply = { version: 1, type: request.type, requestId: request.requestId,
      ...await lifecycle.requestStart(request, { configuration: { mode: 'multi', capacity: 2 }, transition: null, restartRequests: [],
        fences: f.db.listDrainFences(), scenes: [...f.scene].map(([sessionGroup, live]) => ({ ...live, sessionGroup })) }) };
    assert.equal(validateReply(request, reply), true);
    return { kind: reply.ok ? 'accepted' : 'rejected', sent: true, reply };
  };
  f.io = { stdout: { lines: [], write(text) { this.lines.push(JSON.parse(text)); } } };
  return f;
}

test('group start reports started only once the new run is ready, and marks running groups exempt', async t => {
  const f = await fixture(t);
  // The Router writes the slot as running before launch; the run becomes ready two polls later.
  let notReadyPolls = 0;
  f.deps.session.launch = async input => { f.put(input.sessionGroup, { runId: input.runId, ready: false }); };
  const sleep = async ms => {
    f.advance(ms); await f.rounds(1);
    const live = f.scene.get('test:warm');
    if (!live || live.ready) return;
    assert.equal(f.db.listSlotOccupancy().find(row => row.sessionGroup === 'test:warm')?.state, 'running');
    assert.equal(f.io.stdout.lines.length, 0);
    if (++notReadyPolls === 2) f.put('test:warm', { runId: live.runId });
  };
  const code = await runGroupStartCli(['--group', 'test:warm', '--evict-exempt'], { io: f.io, submit: f.submit, db: f.db, now: f.now, sleep });
  const slot = f.db.listSlotOccupancy().find(row => row.sessionGroup === 'test:warm');
  assert.equal(notReadyPolls, 2);
  assert.equal(code, 0);
  assert.deepEqual(f.io.stdout.lines, [{ result: 'started', sessionGroup: 'test:warm', runId: slot.runId, evictExempt: true, ttlExempt: false }]);
  assert.equal(slot.evictExempt, true);
  assert.equal(f.requests[0].type, 'start_group');
  assert.deepEqual(f.db.listOverridesForGroups(['test:warm']), { runtime: [], model: [], credential: [], defaultCredentials: {} });

  // A group already running from ordinary traffic is exempted by running the command on it.
  const live = f.put('test:live');
  const again = await runGroupStartCli(['--group', 'test:live', '--evict-exempt'], { io: f.io, submit: f.submit, db: f.db, now: f.now });
  assert.equal(again, 3);
  assert.deepEqual(f.io.stdout.lines[1], { result: 'already_running', sessionGroup: 'test:live', runId: live.runId, evictExempt: true, ttlExempt: false });
  assert.equal(f.db.listSlotOccupancy().find(row => row.sessionGroup === 'test:live').evictExempt, true);
});

test('group start stops waiting at its timeout and leaves the start request in place', async t => {
  const f = await fixture(t);
  const code = await runGroupStartCli(['--group', 'test:slow', '--timeout', '2'], { io: f.io, submit: f.submit, db: f.db,
    now: f.now, sleep: async ms => { f.advance(ms); } });
  assert.equal(code, 5);
  assert.deepEqual(f.io.stdout.lines, [{ result: 'timeout', sessionGroup: 'test:slow', timeoutSeconds: 2 }]);
  assert.deepEqual(f.db.listPendingContinuations().map(row => row.sessionGroup), ['test:slow']);
});

test('configured group start launches with the saved configuration before the first message', async t => {
  const f = await fixture(t);
  const sessionGroup = 'test:configured';
  const selected = { runtime: 'codex', model: 'example-model', effort: 'high' };
  const submit = async request => {
    const reply = await f.submit(request);
    assert.deepEqual(f.db.resolveSessionLaunchConfig({ sessionGroup, sessionMode: 'multi' }),
      { ...selected, mode: 'override' });
    assert.throws(() => f.db.setSessionRuntimeConfig({ sessionGroup, runtime: selected.runtime }),
      { code: 'SESSION_GROUP_NOT_FOUND' });
    assert.throws(() => f.db.setSessionModelConfig({ sessionGroup, ...selected }), { code: 'SESSION_GROUP_NOT_FOUND' });
    return reply;
  };
  const code = await runGroupStartCli(['--group', sessionGroup, '--runtime', selected.runtime,
    '--model', selected.model, '--effort', selected.effort, '--timeout', '12'], {
    io: f.io, submit, db: f.db, now: f.now,
    sleep: async ms => { f.advance(ms); await f.rounds(1); },
  });
  assert.equal(code, 0);
  assert.deepEqual(f.scene.get(sessionGroup)?.launchConfig, { ...selected, mode: 'override' });
});

test('group start with --ttl-exempt marks the started run and an already-running slot, independently of --evict-exempt', async t => {
  const f = await fixture(t);
  f.deps.session.launch = async input => { f.put(input.sessionGroup, { runId: input.runId }); };
  const sleep = async ms => { f.advance(ms); await f.rounds(1); };
  const code = await runGroupStartCli(['--group', 'test:call', '--ttl-exempt'], { io: f.io, submit: f.submit, db: f.db, now: f.now, sleep });
  const slot = f.db.listSlotOccupancy().find(row => row.sessionGroup === 'test:call');
  assert.equal(code, 0);
  assert.equal(f.requests[0].ttlExempt, true); assert.equal(f.requests[0].evictExempt, false);
  assert.deepEqual(f.io.stdout.lines, [{ result: 'started', sessionGroup: 'test:call', runId: slot.runId, evictExempt: false, ttlExempt: true }]);
  assert.deepEqual([slot.evictExempt, slot.ttlExempt], [false, true]);

  const live = f.put('test:live');
  assert.equal(await runGroupStartCli(['--group', 'test:live'], { io: f.io, submit: f.submit, db: f.db, now: f.now }), 3);
  assert.equal(f.io.stdout.lines[1].ttlExempt, false);
  assert.equal(f.db.listSlotOccupancy().find(row => row.sessionGroup === 'test:live').ttlExempt, false);
  assert.equal(await runGroupStartCli(['--group', 'test:live', '--ttl-exempt'], { io: f.io, submit: f.submit, db: f.db, now: f.now }), 3);
  assert.deepEqual(f.io.stdout.lines[2], { result: 'already_running', sessionGroup: 'test:live', runId: live.runId, evictExempt: false, ttlExempt: true });
  const marked = f.db.listSlotOccupancy().find(row => row.sessionGroup === 'test:live');
  assert.deepEqual([marked.evictExempt, marked.ttlExempt], [false, true]);

  // Clearing the mark keeps the run and its slot.
  const io = { stdout: { lines: [], write(text) { this.lines.push(JSON.parse(text)); } } };
  assert.equal(await runGroupTtlExemptCli(['clear', '--group', 'test:live'], { io, db: f.db }), 0);
  assert.deepEqual(io.stdout.lines[0], { result: 'cleared', sessionGroup: 'test:live', runId: live.runId, ttlExempt: false });
  assert.equal(f.db.listSlotOccupancy().find(row => row.sessionGroup === 'test:live').ttlExempt, false);
  assert.equal(await runGroupTtlExemptCli(['clear', '--group', 'test:absent'], { io, db: f.db }), 6);
  assert.deepEqual(io.stdout.lines[1], { result: 'not_running', sessionGroup: 'test:absent' });
});

test('credential-only CLI start passes admission and pins the runtime in the same transaction', async t => {
  const f = await fixture(t);
  const admission = new SupervisorAdmission({
    startGroup: async request => (await f.submit(request)).reply,
  });
  admission.openEntry();
  const output = await runGroupStartCli(['--group', 'test:credential', '--credential', 'builtin'], {
    db: f.db, io: f.io, now: f.now,
    submit: async request => {
      const reply = await admission.handle(request);
      assert.equal(reply.ok, true);
      return { kind: 'accepted', reply };
    },
    sleep: async () => { f.advance(5000); await f.rounds(3); },
  });
  assert.equal(output, 0);
  assert.deepEqual(f.requests.map(({ credential, runtime, model }) => ({ credential, runtime, model })),
    [{ credential: 'builtin', runtime: undefined, model: undefined }]);
  assert.deepEqual(f.db.listOverridesForGroups(['test:credential']), {
    runtime: [{ sessionGroup: 'test:credential', runtime: 'claude' }],
    model: [], credential: [{ sessionGroup: 'test:credential', runtime: 'claude', credentialId: 'builtin' }],
    defaultCredentials: {},
  });
});

test('credential-only CLI start rejects an active upgrade before supervisor submission', async t => {
  const marker = path.join(process.env.ZYLOS_DIR, '.zylos/upgrade/active.json');
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  fs.writeFileSync(marker, '{}');
  t.after(() => fs.unlinkSync(marker));
  const lines = [];
  const code = await runGroupStartCli(['--group', 'test:credential', '--credential', 'builtin'], {
    db: {}, io: { stdout: { write: text => lines.push(JSON.parse(text)) } },
    submit: () => assert.fail('upgrade must block submission'),
  });
  assert.equal(code, 1);
  assert.match(lines[0].code, /^UPGRADE_/);
});
