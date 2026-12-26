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
    resolveTargetRuntime: () => { throw new Error('dream must not probe Origin'); },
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
    resolveTargetRuntime: () => assert.fail('catalog refresh must not probe runtime health'),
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
