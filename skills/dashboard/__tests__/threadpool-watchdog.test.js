import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ThreadpoolWatchdog } from '../src/lib/threadpool-watchdog.js';

const hung = () => new Promise(() => {});
const flush = () => new Promise(resolve => setImmediate(resolve));
const epoch = Date.UTC(2026, 0, 1);

function setup(t, overrides = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-'));
  const logDir = path.join(dataDir, 'logs');
  fs.mkdirSync(logDir);
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  let time = 0;
  let interval;
  const timeouts = new Map();
  const timers = {
    setInterval(fn, ms) {
      assert.equal(ms, 5000);
      interval = fn;
      return { unref() {} };
    },
    clearInterval() { interval = null; },
    setTimeout(fn, ms) {
      const timer = {};
      timeouts.set(timer, { fn, at: time + ms });
      return timer;
    },
    clearTimeout(timer) { timeouts.delete(timer); },
  };
  const logs = [], exits = [], shutdowns = [];
  const watchdog = new ThreadpoolWatchdog({
    dataDir, timers, now: () => time, wallNow: () => epoch + time, probe: hung, writeMarker: hung,
    log: message => logs.push(message), exit: code => exits.push(code), ...overrides,
  });
  watchdog.start(code => {
    shutdowns.push(code);
    return overrides.shutdown?.();
  });
  t.after(() => watchdog.stop());
  async function tick(ms = 5000) {
    time += ms;
    interval?.();
    await flush();
  }
  async function advance(ms) {
    time += ms;
    for (const [timer, { fn, at }] of timeouts) {
      if (at > time) continue;
      timeouts.delete(timer);
      fn();
    }
    await flush();
  }
  async function detectWedge() {
    for (let i = 0; i < 13; i += 1) await tick();
  }
  async function wedge() {
    await detectWedge();
    await advance(100);
  }
  return { watchdog, dataDir, logDir, logs, exits, shutdowns, tick, advance, detectWedge, wedge,
    history: path.join(dataDir, 'threadpool-watchdog.json') };
}

test('a single pending probe wedges at 60 seconds and reports once before shutdown', async t => {
  let probes = 0;
  const s = setup(t, { probe: () => { probes += 1; return hung(); } });
  for (let i = 0; i < 12; i += 1) await s.tick();
  assert.equal(s.watchdog.snapshot().ok, true, 'before the 60 second threshold');
  await s.tick();
  assert.deepEqual(s.watchdog.snapshot(), { ok: false, probe_pending_ms: 60000, last_ok_at: null, wedged_at: epoch + 65000 });
  assert.equal(fs.readdirSync(s.logDir).length, 1, 'report precedes restart');
  assert.deepEqual(s.shutdowns, []);
  await s.advance(100);
  assert.deepEqual(s.shutdowns, [1]);
  assert.deepEqual(s.exits, [1]);
  for (let i = 0; i < 13; i += 1) await s.tick();
  await s.advance(100);
  assert.equal(fs.readdirSync(s.logDir).length, 1, 'wedge was handled once');
  assert.equal(probes, 1);
  assert.deepEqual(s.exits, [1]);
});

test('a probe that responds after 50 seconds resets the age for the next probe', async t => {
  let respond;
  const s = setup(t, { probe: () => new Promise(resolve => { respond = resolve; }) });
  for (let i = 0; i < 11; i += 1) await s.tick();
  respond();
  await flush();
  assert.deepEqual(s.watchdog.snapshot(), { ok: true, probe_pending_ms: 0, last_ok_at: epoch + 55000 });
  await s.tick();
  await s.tick();
  assert.equal(s.watchdog.snapshot().probe_pending_ms, 5000);
  assert.deepEqual(s.exits, []);
});

test('elapsed time without enough live timer ticks does not wedge', async t => {
  const s = setup(t);
  await s.tick();
  for (let i = 0; i < 5; i += 1) await s.tick(15_000);
  assert.equal(s.watchdog.snapshot().probe_pending_ms, 75000);
  assert.equal(s.watchdog.snapshot().ok, true);
  assert.deepEqual(s.exits, []);
});

test('a rejected stat still counts as a threadpool response', async t => {
  const s = setup(t, { probe: async () => { throw Object.assign(new Error(), { code: 'ENOENT' }); } });
  for (let i = 0; i < 14; i += 1) await s.tick();
  assert.deepEqual(s.watchdog.snapshot(), { ok: true, probe_pending_ms: 0, last_ok_at: epoch + 70000 });
  assert.deepEqual(s.exits, []);
});

test('the restart budget suppresses the fourth attempt and expires after one hour', async t => {
  const s = setup(t);
  fs.writeFileSync(s.history, JSON.stringify([epoch - 3000, epoch - 2000, epoch - 1000]));
  await s.wedge();
  assert.equal(s.watchdog.snapshot().ok, false);
  assert.equal(s.watchdog.snapshot().restart_suppressed, true);
  assert.deepEqual(s.exits, []);
  assert.deepEqual(s.shutdowns, []);

  const expired = setup(t);
  fs.writeFileSync(expired.history, JSON.stringify([epoch - 3_600_000, epoch - 2000, epoch - 1000]));
  await expired.wedge();
  assert.deepEqual(expired.exits, [1]);
  assert.deepEqual(JSON.parse(fs.readFileSync(expired.history)), [epoch - 2000, epoch - 1000, epoch + 65100]);
  assert.equal(fs.statSync(expired.history).mode & 0o777, 0o600);
});

test('corrupt restart history suppresses automatic restart and logs the failure', async t => {
  const s = setup(t);
  fs.writeFileSync(s.history, '{');

  await s.wedge();

  assert.equal(s.watchdog.snapshot().restart_suppressed, true);
  assert.deepEqual(s.shutdowns, []);
  assert.deepEqual(s.exits, []);
  assert.match(s.logs.join('\n'), /restart history failed \(SyntaxError\)/);
});

test('stopping during evidence collection leaves the restart budget untouched', async t => {
  const s = setup(t);
  await s.detectWedge();
  assert.equal(s.watchdog.snapshot().ok, false);
  assert.equal(s.watchdog.snapshot().kind, undefined);

  s.watchdog.stop();
  await s.advance(100);

  assert.equal(s.watchdog.snapshot().kind, 'not_dispatched');
  assert.equal(fs.existsSync(s.history), false);
  assert.deepEqual(s.shutdowns, []);
  assert.deepEqual(s.exits, []);
});

test('a hung shutdown forces exit 1 at the referenced 10 second deadline', async t => {
  const s = setup(t, { shutdown: hung });
  await s.wedge();
  await s.advance(9999);
  assert.deepEqual(s.exits, []);
  await s.advance(1);
  assert.deepEqual(s.exits, [1]);
});

test('reports omit environment and network data, use mode 0600 and keep five', async t => {
  const report = {
    getReport() {
      return {
        excludedByNode: [this.excludeEnv, this.excludeNetwork],
        environmentVariables: { FAKE: 'fixture' }, header: { networkInterfaces: ['fixture'] },
        workers: [{ environmentVariables: { FAKE: 'nested' }, libuv: [{ type: 'tcp' }] }],
      };
    },
  };
  const s = setup(t, { report });
  for (let i = 1; i <= 5; i += 1) fs.writeFileSync(path.join(s.logDir, `threadpool-wedge-2020-0${i}.json`), '{}');
  await s.wedge();
  const names = fs.readdirSync(s.logDir).sort();
  assert.equal(names.length, 5);
  assert.equal(names[0], 'threadpool-wedge-2020-02.json');
  const file = path.join(s.logDir, names.at(-1));
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), { excludedByNode: [true, true], header: {}, workers: [{ libuv: [] }] });
  assert.match(s.logs.join('\n'), /kind=not_dispatched active=\{/);
});

test('marker presence distinguishes dispatch from an unobserved marker', async t => {
  for (const [write, kind] of [[file => fs.writeFileSync(file, 'x'), 'completion_lost'], [hung, 'not_dispatched']]) {
    const s = setup(t, { writeMarker: write });
    await s.wedge();
    assert.equal(s.watchdog.snapshot().kind, kind);
    assert.ok(!fs.readdirSync(s.dataDir).some(name => name.startsWith('.tp-probe-')));
  }
});

test('a marker arriving during cleanup leaves the classification intact', async t => {
  let marker;
  const s = setup(t, { writeMarker: file => { marker = file; } });
  await s.detectWedge();
  assert.ok(marker);
  const rmdir = fs.rmdirSync;
  let removalAttempts = 0;
  const mock = t.mock.method(fs, 'rmdirSync', (dir, ...args) => {
    if (dir === path.dirname(marker) && ++removalAttempts === 1) {
      fs.writeFileSync(marker, 'x', { flag: 'wx' });
    }
    return rmdir(dir, ...args);
  });
  try {
    await s.advance(100);
  } finally {
    mock.mock.restore();
  }
  assert.equal(removalAttempts, 2);
  assert.equal(s.watchdog.snapshot().kind, 'not_dispatched');
  assert.ok(!fs.existsSync(path.dirname(marker)));
});
