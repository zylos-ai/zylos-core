import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SupervisorMachineTasks } from '../supervisor-machine-tasks.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { enqueueMachineControl } from '../machine-control.js';

test('all machine notices select Origin in multi and NULL single without fallback',async()=>{
  for(const mode of ['single','multi']) {
    let args;const result=await enqueueMachineControl(['enqueue','--content','notice','--priority','3','--no-ack-suffix'],{readMode:()=>({mode}),run:input=>{args=input;return {ok:false,output:'TRANSITION_OPEN'};}});
    assert.equal(result.ok,false);assert.equal(args.includes('--group'),mode==='multi');
    if(mode==='multi')assert.equal(args.at(-1),'origin');
  }
  await assert.rejects(enqueueMachineControl([],{readMode:()=>{throw new Error('unreadable');},run:()=>{throw new Error('must not run');}}),/unreadable/);
});


test('dream uses the configured local calendar, catches up once, and waits through a mode transition', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dream-schedule-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, '.env'), 'TZ=Asia/Tokyo\n');
  const config = { upgrade_check_enabled: false, daily_upgrade_enabled: false,
    usage_monitor_enabled: false, usage_alert_enabled: false };
  let now;
  const calls = [];
  const tasks = new SupervisorMachineTasks({
    zylosDir: root, readConfig: () => config, now: () => now,
    refresh: async () => ({ status: 'unchanged', revision: 1 }),
    execute: async (script, timeout, options) => {
      calls.push({ script: path.basename(script), date: options?.args?.[0] });
      if (options?.args?.[0] === '2026-11-12') throw new Error('example process failure');
    },
    resolveHealthTarget: () => { throw new Error('dream must not probe Origin'); },
  });
  t.after(() => tasks.stop());
  const tick = async (date, transition = null) => {
    now = Date.parse(date);
    await tasks.tick({ configuration: { legacy: true }, transition });
    await Promise.all([...tasks.pending.values()]);
  };

  await tick('2026-11-09T22:59:00Z');
  assert.deepEqual(calls.filter(call => call.script === 'dream.js'), []);
  await tick('2026-11-09T23:00:00Z');
  assert.deepEqual(calls.filter(call => call.script === 'dream.js'), [{ script: 'dream.js', date: '2026-11-10' }]);
  await tick('2026-11-10T02:00:00Z');
  assert.deepEqual(calls.filter(call => call.script === 'dream.js'), [{ script: 'dream.js', date: '2026-11-10' }]);

  config.memory_dream_hour = '4';
  await tick('2026-11-10T17:00:00Z');
  assert.equal(calls.length, 2);
  await tick('2026-11-10T18:00:00Z');
  await tick('2026-11-10T19:00:00Z');
  assert.deepEqual(calls.slice(2), [{ script: 'daily-commit.js', date: undefined }, { script: 'dream.js', date: '2026-11-11' }]);

  await tick('2026-11-11T19:00:00Z', {});
  assert.equal(calls.length, 5);
  await tick('2026-11-11T20:00:00Z');
  await tick('2026-11-11T21:00:00Z');
  assert.equal(calls.length, 6);
  assert.equal(calls.at(-1).date, '2026-11-12');
  assert.equal(tasks.state('daily-memory-dream-state').last_status, 'failed');
});

test('catalog refresh runs at the local daily boundary and records its result', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-schedule-'));
  fs.writeFileSync(path.join(root, '.env'), 'TZ=Asia/Singapore\n');
  const calls = [], logs = [];
  let now;
  const tasks = new SupervisorMachineTasks({
    zylosDir: root, now: () => now,
    readConfig: () => ({ memory_dream_hour: 23 }),
    refresh: async options => {
      calls.push(options);
      return calls.length === 1
        ? { status: 'failed', revision: 1, reason: 'network' }
        : { status: 'unchanged', revision: 1 };
    },
    log: line => logs.push(line),
    resolveHealthTarget: () => assert.fail('catalog refresh must not probe runtime health'),
    execute: () => assert.fail('no other task is due'),
  });
  t.after(async () => {
    await tasks.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const tick = async date => {
    now = Date.parse(date);
    await tasks.tick({ transition: {} });
    await Promise.all([...tasks.pending.values()]);
  };
  const key = 'model-catalog-refresh-state';
  await tick('2026-11-10T16:59:00Z');
  assert.equal(calls.length, 0);
  await tick('2026-11-10T17:00:00Z');
  assert.deepEqual(calls, [{ zylosDir: root }]);
  assert.equal(tasks.state(key).last_status, 'failed');
  assert.match(logs[0], /network/);
  await tick('2026-11-10T17:30:00Z');
  assert.equal(calls.length, 1);
  await tick('2026-11-11T18:00:00Z');
  assert.equal(calls.length, 2);
  assert.equal(tasks.state(key).last_status, 'ok');
  assert.equal(logs.length, 2);
  assert.match(logs[1], /unchanged/);
});

test('disabled automatic dreaming leaves the daily state open while commit catches up', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dream-switch-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, '.env'), 'TZ=Asia/Singapore\n');
  const config = { memory_dream_hour: '2', memory_dream_enabled: false };
  const calls = [];
  const tasks = new SupervisorMachineTasks({
    zylosDir: root, readConfig: () => config, now: () => Date.parse('2026-11-10T01:05:00Z'),
    refresh: async () => ({ status: 'unchanged', revision: 1 }),
    execute: script => calls.push(path.basename(script)),
  });
  t.after(() => tasks.stop());
  const tick = async () => {
    await tasks.tick({ configuration: { legacy: true } });
    await Promise.all([...tasks.pending.values()]);
  };
  for (const off of [false, 'false']) {
    config.memory_dream_enabled = off;
    await tick();
    assert.deepEqual(calls, ['daily-commit.js']);
    assert.equal(tasks.state('daily-memory-dream-state'), null);
  }
  assert.equal(tasks.state('daily-memory-commit-state').last_status, 'ok');
  config.memory_dream_enabled = true;
  await tick();
  assert.deepEqual(calls, ['daily-commit.js', 'dream.js']);
  assert.equal(tasks.state('daily-memory-dream-state').last_date, '2026-11-10');
});

test('tick shares one quota scan while isolating credential health, cooldowns and files', async t => {
  const { createSessionReader } = await import('../../../../cli/lib/session-state-reader-async.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'credential-usage-tick-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, '.env'), 'TZ=Asia/Singapore\n');
  const activity = path.join(root, 'activity-monitor');
  const teams = [['fixture00001', 'Team A'], ['fixture00002', 'Team B']];
  const now = Date.parse('2026-10-22T03:00:00Z');
  const expiry = 4102444800;
  const identities = new Map();
  for (const [id] of teams) {
    const dir = path.join(root, '.zylos', 'credentials', id);
    const group = path.join(activity, 'session-groups', id);
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(group, { recursive: true });
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ v: 1, id, runtime: 'claude', kind: 'api-key',
      baseUrl: null, rev: '0'.repeat(16), updatedAt: now - 100 }));
    fs.writeFileSync(path.join(group, 'statusline.json'), JSON.stringify({ session_id: id,
      zylos: { v: 1, runId: id, credential: id, capturedAt: now },
      rate_limits: { seven_day: { used_percentage: 96, resets_at: expiry } } }));
    identities.set(id, { runtime: 'claude', present: true, ready: true, sessionId: id, runId: id,
      launchConfig: { runtime: 'claude', credential: id } });
  }
  const [a, b] = teams.map(([id]) => id);
  const usage = id => path.join(activity, 'usage' + (id ? '.' + id : '') + '.json');
  const alert = id => path.join(activity, 'usage-alert-state' + (id ? '.' + id : '') + '.json');
  fs.writeFileSync(usage(), '{}');
  fs.writeFileSync(alert(), '{}');
  fs.writeFileSync(alert(a), JSON.stringify({ lastNotifiedTier: 'critical', lastNotifiedAt: new Date(now - 2000).toISOString() }));
  const notes = [], logs = [];
  let rejectScan;
  const stalledScan = new Promise((_resolve, reject) => { rejectScan = reject; });
  let gate = stalledScan, calls = 0, currentTime = now;
  const reader = createSessionReader({ env: { ZYLOS_DIR: root }, now: () => currentTime,
    open: async () => ({ close: async () => {} }), observeAll: async () => identities });
  const tasks = new SupervisorMachineTasks({
    zylosDir: root, now: () => currentTime,
    readConfig: () => ({ upgrade_check_enabled: false, memory_dream_enabled: false, usage_monitor_enabled: false,
      usage_alert_enabled: true, usage_alert_interval: 1 }),
    execute: async () => '', refresh: async () => ({ status: 'unchanged' }),
    enqueue: async args => { notes.push(args[args.indexOf('--content') + 1]); return { ok: true }; },
    log: message => logs.push(message),
    listHealthTargets: () => [{ runtime: 'claude', credential: 'builtin' },
      ...teams.map(([credential, name]) => ({ runtime: 'claude', credential, name }))],
    readHealth: ({ credential }) => ({ health: credential === 'builtin' ? 'auth_failed' : 'ok' }),
    readUsage: async runtime => { calls++; await gate; return reader.readLiveAccountUsage(runtime); },
  });
  const tick = () => tasks.tick({ configuration: {} });
  const drain = () => Promise.all([...tasks.pending.values()]);
  await tick();
  assert.equal(calls, 1);
  assert.equal(tasks.pending.has('usage:claude.' + a), true);
  assert.equal(tasks.pending.has('usage:claude.' + b), true);
  rejectScan(new Error('fixture scan failed'));
  await drain();
  assert.equal(tasks.pending.size, 0);
  assert.equal(logs.filter(message => message.includes('fixture scan failed')).length, 2);
  gate = Promise.resolve();
  await tick();
  await drain();
  assert.equal(calls, 2);
  assert.equal(notes.length, 1);
  assert.match(notes[0], /🔴 Usage Critical\nCredential: Team B \(claude\)/);
  for (const id of [a, b]) {
    assert.equal(JSON.parse(fs.readFileSync(usage(id))).weeklyAll.percent, 96);
    assert.equal(JSON.parse(fs.readFileSync(alert(id))).lastObservedTier, 'critical');
  }
  assert.equal(fs.readFileSync(usage(), 'utf8'), '{}');
  assert.equal(fs.readFileSync(alert(), 'utf8'), '{}');

  const before = fs.readFileSync(usage(a), 'utf8');
  const meta = path.join(root, '.zylos', 'credentials', a, 'meta.json');
  fs.writeFileSync(meta, JSON.stringify({ ...JSON.parse(fs.readFileSync(meta)), updatedAt: now + 1, rev: '1'.repeat(16) }));
  fs.writeFileSync(alert(a), '{}'); // A would notify if its previous account were still eligible.
  currentTime += 5000;
  await tick();
  await drain();
  assert.equal(calls, 3);
  assert.equal(notes.length, 1);
  assert.equal(fs.readFileSync(usage(a), 'utf8'), before);
});

test('builtin tick preserves regular and pool notification text and state files', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'builtin-quota-tick-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const date = new Date('2026-10-22T03:00:00Z');
  t.mock.timers.enable({ apis: ['Date'], now: date });
  fs.writeFileSync(path.join(root, '.env'), 'TZ=Asia/Singapore\n');
  const notes = [];
  const tasks = new SupervisorMachineTasks({
    zylosDir: root, readConfig: () => ({ upgrade_check_enabled: false, memory_dream_enabled: false,
      usage_monitor_enabled: false, usage_alert_enabled: true }),
    execute: async () => '', refresh: async () => ({ status: 'unchanged' }),
    enqueue: async args => { notes.push(args[args.indexOf('--content') + 1]); return { ok: true }; },
    listHealthTargets: () => [{ runtime: 'claude', credential: 'builtin' }, { runtime: 'agy', credential: 'builtin' }],
    readHealth: () => ({ health: 'ok' }),
    readUsage: async runtime => new Map([['builtin', runtime === 'claude'
      ? { sevenDay: { usedPercentage: 96, resetsAt: 4102444800 } }
      : { pools: [{ id: 'pro', label: 'Pro', fiveHour: { usedPercentage: 90 } }] }]]),
  });
  await tasks.tick({ configuration: {} });
  await Promise.all([...tasks.pending.values()]);
  const prefix = 'Usage alert received from activity monitor. Please forward this to the owner via their preferred DM channel:\n\n';
  assert.deepEqual(notes.slice().sort(), [
    prefix + 'Usage high (Pro)\n5-hour: 90% used',
    prefix + '🔴 Usage Critical\n\nWeekly (all models): 96% used\nSession: 0% used\nResets: 4102444800\n\nApproaching plan limit. Consider reducing activity to avoid interruption.',
  ].sort());
  const activity = path.join(root, 'activity-monitor');
  const iso = date.toISOString();
  const usage = { lastCheck: iso, lastCheckEpoch: date.getTime() / 1000,
    session: { percent: null, resets: null }, weeklyAll: { percent: 96, resets: 4102444800 },
    weeklySonnet: { percent: null, resets: null }, fiveHour: { percent: null, resets: null },
    tier: 'critical', statusShape: 'account_sampler' };
  const read = file => fs.readFileSync(path.join(activity, file), 'utf8');
  const stateBytes = value => JSON.stringify(value) + '\n';
  assert.equal(read('usage.json'), stateBytes(usage));
  assert.equal(read('usage-alert-state.json'), stateBytes({ version: 1, lastCheckedAt: iso,
    sourceRuntime: 'claude', lastObservedTier: 'critical', lastNotifiedTier: 'critical', lastNotifiedAt: iso }));
  assert.equal(read('usage-agy.json'), stateBytes({ lastCheck: iso, lastCheckEpoch: date.getTime() / 1000,
    session: {}, weeklyAll: {}, weeklySonnet: {}, fiveHour: {}, tier: 'ok', statusShape: 'account_sampler',
    pools: [{ id: 'pro', label: 'Pro', usage: { sessionPercent: null, sessionResets: null,
      fiveHourPercent: 90, fiveHourResets: null, weeklyAllPercent: null, weeklyAllResets: null,
      weeklySonnetPercent: null, weeklySonnetResets: null } }] }));
  assert.equal(read('usage-agy-alert-state.json'), stateBytes({ version: 1, lastCheckedAt: iso,
    sourceRuntime: 'agy', pools: { pro: { lastNotifiedTier: 'high', lastNotifiedAt: iso, lastObservedTier: 'high' } } }));
});
