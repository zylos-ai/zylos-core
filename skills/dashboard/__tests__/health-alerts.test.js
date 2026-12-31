import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { notifyOwner, OPS_NOTICE_OFF } from '../../comm-bridge/scripts/c4-owner-alert.js';
import { createHealthAlerts } from '../src/lib/collectors/health-alerts.js';

const normal = { mem_total_bytes: 1000, mem_used_bytes: 700, swap_in_pages: 0, swap_out_pages: 0,
  memory_psi_avg300: 0, disk_used_pct: 30 };
const swapPressure = { mem_used_bytes: 910, swap_out_pages: 81 };
const diskPressure = { disk_used_pct: 91 };
const service = (name, status, restart_time = 10) => ({ name, pm2_env: { status, restart_time } });

function fixture(t, { directResults = [], queueResult = { ok: true }, queueResults = [], sendAlert } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dashboard-health-alerts-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const file = path.join(dataDir, 'health-alerts.json');
  let time = 0, enabled = true;
  const messages = [], attempts = [];
  const start = () => createHealthAlerts({
    dataDir, now: () => time, readEnabled: () => enabled,
    sendAlert: async (content, options) => {
      attempts.push(['direct', options]);
      if (sendAlert) return sendAlert(content, options);
      const result = directResults.length ? directResults.shift() : true;
      if (result instanceof Error) throw result;
      return result;
    },
    sendToOrigin: async content => {
      attempts.push(['queue']);
      messages.push(content);
      return queueResults.length ? queueResults.shift() : queueResult;
    },
    log() {},

  });
  let monitor = start();
  return {
    messages, attempts, file,
    system: (at, sample = {}) => { time = at; return monitor.observeSystem({ ...normal, ...sample }); },
    pm2: (at, ...processes) => { time = at; return monitor.observePm2({ processes }); },
    restart: () => { monitor = start(); },
    enable: value => { enabled = value; },
    persisted: () => JSON.parse(fs.readFileSync(file, 'utf8')),
  };
}

test('low available memory alerts after five minutes of continuous paging', async t => {
  const f = fixture(t);
  await f.system(0, { mem_used_bytes: 910, swap_in_pages: null, swap_out_pages: null });
  for (let time = 30_000; time < 300_000; time += 30_000) await f.system(time, swapPressure);
  assert.deepEqual(f.messages, []);
  await f.system(300_000, swapPressure);
  assert.equal(f.messages.length, 1);
  assert.match(f.messages[0], /Memory pressure: available memory 9%.*out 81 pages/);
});

test('a sample without paging interrupts the five-minute window', async t => {
  const f = fixture(t);
  await f.system(0);
  for (let time = 30_000; time <= 420_000; time += 30_000) {
    await f.system(time, time === 150_000 ? { mem_used_bytes: 910 } : swapPressure);
  }
  assert.deepEqual(f.messages, []);
  await f.system(450_000, swapPressure);
  assert.equal(f.messages.length, 1);
});

test('PSI at 10% triggers independently of available memory and paging', async t => {
  const f = fixture(t);
  await f.system(0, { memory_psi_avg300: 9.99 });
  assert.deepEqual(f.messages, []);
  await f.system(30_000, { memory_psi_avg300: 10 });
  assert.equal(f.messages.length, 1);
  assert.match(f.messages[0], /PSI some avg300 10%/);
  assert.doesNotMatch(f.messages[0], /pm2/i);
});

test('macOS pressure must stay at warning or above for five sampled minutes', async t => {
  const f = fixture(t);
  const level = (time, value) => f.system(time, { memory_psi_avg300: null, memory_pressure_level: value });
  for (let time = 0; time < 240_000; time += 30_000) await level(time, 2);
  await level(240_000, 1);
  assert.deepEqual(f.messages, []);
  for (let time = 270_000; time < 570_000; time += 30_000) await level(time, 2);
  assert.deepEqual(f.messages, []);
  await level(570_000, 2);
  await level(600_000, 4);
  assert.equal(f.messages.length, 1);
  assert.match(f.messages[0], /macOS memory pressure level 2/);
});

test('full swap with available memory and no paging never alerts', async t => {
  const f = fixture(t);
  for (let time = 0; time <= 600_000; time += 30_000) {
    await f.system(time, { swap_used_bytes: 4096, swap_total_bytes: 4096 });
  }
  assert.deepEqual(f.messages, []);
  assert.equal(fs.existsSync(f.file), false);
});

test('disk alerts only above 90%', async t => {
  const f = fixture(t);
  await f.system(0, { disk_used_pct: 90 });
  assert.deepEqual(f.messages, []);
  await f.system(30_000, diskPressure);
  assert.equal(f.messages.length, 1);
  assert.match(f.messages[0], /Disk usage: 91%/);
  assert.match(f.messages[0], /Investigate the cause and fix it if you can/);
  assert.match(f.messages[0], /use zylos alert and explain the impact in plain language/);
  assert.doesNotMatch(f.messages[0], /--audience|Core handles the initial alert/);
  assert.doesNotMatch(f.messages[0], /pm2/i);
});

test('PM2 reports errored services independently', async t => {
  const f = fixture(t);
  await f.pm2(0, service('worker', 'online'), service('scheduler', 'online'));
  await f.pm2(60_000, service('worker', 'errored'), service('scheduler', 'online'));
  await f.pm2(120_000, service('worker', 'errored'), service('scheduler', 'errored'));
  assert.equal(f.messages.length, 2);
  assert.match(f.messages[0], /PM2 service "worker" is errored \(restart count: 10\)/);
  assert.match(f.messages[1], /PM2 service "scheduler" is errored/);
  assert.match(f.messages[0], /Use pm2 list to inspect status and pm2 logs <name> --lines 100 --nostream/);
  assert.match(f.messages[0], /Never run pm2 jlist, pm2 prettylist, pm2 describe, or pm2 env/);
});

test('PM2 stopped does not alert', async t => {
  const f = fixture(t);
  await f.pm2(0, service('worker', 'stopped', 99));
  assert.deepEqual(f.messages, []);
});

test('repeated or overlapping samples send once and leave the persisted list untouched', async t => {
  const f = fixture(t);
  await Promise.all([f.system(0, diskPressure), f.system(30_000, diskPressure)]);
  const file = fs.statSync(f.file);
  await f.system(60_000, diskPressure);
  assert.equal(f.messages.length, 1);
  assert.deepEqual(fs.statSync(f.file), file);
  assert.deepEqual(f.attempts, [['direct', { audience: 'ops', reportUnknown: true }], ['queue']]);
});

const direct = ['direct', { audience: 'ops', reportUnknown: true }];
const queue = ['queue'];

test('a successful direct alert is reported even when the single queue attempt fails', async t => {
  const f = fixture(t, { queueResult: { ok: false } });
  await f.system(0, diskPressure);
  await f.system(300_000, diskPressure);
  assert.deepEqual(f.attempts, [direct, queue]);
  assert.deepEqual(f.persisted(), ['disk']);
});

test('direct failure retries at five minutes without queuing a second investigation', async t => {
  const f = fixture(t, { directResults: [false, true] });
  await f.system(0, diskPressure);
  assert.equal(fs.existsSync(f.file), false);
  await f.system(299_999, diskPressure);
  assert.deepEqual(f.attempts, [direct, queue]);
  await f.system(300_000, diskPressure);
  await f.system(600_000, diskPressure);
  assert.deepEqual(f.attempts, [direct, queue, direct]);
  assert.deepEqual(f.persisted(), ['disk']);
});

test('unconfirmed direct delivery is persisted and never retried in the episode', async t => {
  const unknown = Object.assign(new Error('unconfirmed'), { code: 'OWNER_NOTICE_SEND_UNKNOWN' });
  const f = fixture(t, { directResults: [unknown] });
  await f.system(0, diskPressure);
  assert.deepEqual(f.persisted(), ['disk']);
  f.restart();
  await f.system(300_000, diskPressure);
  assert.deepEqual(f.attempts, [direct, queue]);
});

test('thirty minutes of continuous normal samples clears a reported rule silently', async t => {
  const f = fixture(t);
  await f.system(0, diskPressure);
  for (let time = 30_000; time < 1_830_000; time += 30_000) await f.system(time);
  assert.deepEqual(f.persisted(), ['disk']);
  await f.system(1_830_000);
  assert.deepEqual(f.persisted(), []);
  assert.equal(f.messages.length, 1);
  await f.system(1_860_000, diskPressure);
  assert.deepEqual(f.attempts, [direct, queue, direct, queue]);
});

test('missing samples cannot complete a recovery window', async t => {
  const f = fixture(t);
  await f.system(0, diskPressure);
  await f.system(30_000);
  await f.system(1_860_000);
  await f.system(1_890_000, diskPressure);
  assert.equal(f.messages.length, 1);
  assert.deepEqual(f.persisted(), ['disk']);
});

test('restart reloads the reported list and starts recovery at the first normal sample', async t => {
  const f = fixture(t);
  await f.system(0, diskPressure);
  await f.system(30_000);
  f.restart();
  await f.system(60_000, diskPressure);
  assert.equal(f.messages.length, 1);
  for (let time = 90_000; time < 1_890_000; time += 30_000) await f.system(time);
  assert.deepEqual(f.persisted(), ['disk']);
  await f.system(1_890_000);
  assert.deepEqual(f.persisted(), []);
});

test('PM2 deletion removes the service from the persisted list and permits a new alert', async t => {
  const f = fixture(t);
  await f.pm2(0, service('worker', 'errored'));
  await f.pm2(60_000);
  assert.deepEqual(f.persisted(), []);
  await f.pm2(120_000, service('worker', 'errored'));
  assert.equal(f.messages.length, 2);
});

test('disabled health alerts send no system or PM2 controls', async t => {
  const f = fixture(t);
  f.enable(false);
  await f.system(0, { ...diskPressure, memory_psi_avg300: 10 });
  await f.pm2(0, service('worker', 'errored'));
  assert.deepEqual(f.messages, []);
  assert.equal(fs.existsSync(f.file), false);
});

test('health alerts respect operational routing while investigation still queues', async t => {
  const deliveries = [];
  let opsToTarget = false;
  const f = fixture(t, {
    sendAlert: (message, options) => notifyOwner(message, {
      ...options,
      readConfig: () => ({ alert_target: 'fixture:owner', ops_alerts: opsToTarget }),
      sendAlert: async (target, content) => { deliveries.push({ target, content }); return true; },
      log() {},
    }),
  });
  await f.system(0, diskPressure);
  assert.deepEqual(deliveries, []);
  assert.deepEqual(f.persisted(), ['disk']);
  assert.equal(f.messages.length, 1);
  assert.match(f.messages[0], /Investigate the cause and fix it if you can/);
  assert.match(f.messages[0], /use zylos alert and explain the impact in plain language/);
  assert.doesNotMatch(f.messages[0], /--audience|Operational alerts are disabled/);

  f.restart();
  await f.system(300_000, diskPressure);
  assert.deepEqual(f.attempts, [direct, queue]);
  opsToTarget = true;
  await f.system(600_000, diskPressure);
  assert.deepEqual(deliveries, []);
  assert.deepEqual(f.attempts, [direct, queue]);

  for (let time = 630_000; time <= 2_430_000; time += 30_000) await f.system(time);
  await f.system(2_460_000, diskPressure);
  assert.deepEqual(deliveries.map(({ target }) => target), [{ channel: 'fixture', endpoint: 'owner' }]);
  assert.match(deliveries[0].content, /Disk/);
  assert.deepEqual(f.persisted(), ['disk']);
  assert.deepEqual(f.attempts, [direct, queue, direct, queue]);
  assert.equal(f.messages[1], f.messages[0]);
});

test('disabled operational delivery retries only a definite queue failure at five minutes', async t => {
  const f = fixture(t, {
    directResults: [OPS_NOTICE_OFF],
    queueResults: [{ ok: false }, { ok: true }],
  });
  await f.system(0, diskPressure);
  assert.equal(fs.existsSync(f.file), false);
  await f.system(299_999, diskPressure);
  assert.deepEqual(f.attempts, [direct, queue]);
  await f.system(300_000, diskPressure);
  assert.deepEqual(f.persisted(), ['disk']);
  await f.system(600_000, diskPressure);
  assert.deepEqual(f.attempts, [direct, queue, queue]);
});

test('disabled operational delivery persists an unconfirmed investigation', async t => {
  const f = fixture(t, { directResults: [OPS_NOTICE_OFF], queueResult: { ok: false, unknown: true } });
  await f.system(0, diskPressure);
  assert.deepEqual(f.persisted(), ['disk']);
  f.restart();
  await f.system(300_000, diskPressure);
  assert.deepEqual(f.attempts, [direct, queue]);
});
