import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { readMemorySample, readSwap, SystemCollector } from '../src/lib/collectors/system-collector.js';
import { createCgroupCollector } from '../src/lib/cgroup-resources.js';
import { createHealthAlerts } from '../src/lib/collectors/health-alerts.js';
import { hostSeries } from '../src/lib/workbench/host-series.js';

test('Linux swap occupancy, paging counters and PSI some avg300 are read independently', () => {
  const contents = {
    '/proc/meminfo': 'SwapTotal: 1024 kB\nSwapFree: 128 kB\n',
    '/proc/vmstat': 'pswpin 23\npswpout 47\n',
    '/proc/pressure/memory': 'some avg10=1.00 avg60=2.00 avg300=10.50 total=400\nfull avg10=0.00 avg60=0.00 avg300=99.99 total=300\n',
  };
  const readFile = file => {
    if (!Object.hasOwn(contents, file)) throw new Error('fixture file not found');
    return contents[file];
  };
  assert.deepEqual(readSwap({ platform: 'linux', readFile }), { totalBytes: 1048576, usedBytes: 917504 });
  const pressure = () => readMemorySample({ platform: 'linux', readFile });
  assert.deepEqual(pressure(), { memory: null, swapCounters: { in: 23, out: 47 }, psiAvg300: 10.5, pressureLevel: null });
  delete contents['/proc/pressure/memory'];
  assert.deepEqual(pressure(), { memory: null, swapCounters: { in: 23, out: 47 }, psiAvg300: null, pressureLevel: null });
});

test('collector measures deltas only across comparable samples and publishes swap usage to the host panel API', async () => {
  const rows = [];
  const store = { insertMetric: row => rows.push(row), upsertSourceHealth() {}, queryMetrics: () => rows };
  const cgroupCollector = { sample() {}, read: () => ({ cgroup_version: 'none' }) };
  const swap = { totalBytes: 8000, usedBytes: 4000 };
  let swapCounters = { in: 10, out: 20 };
  const collector = new SystemCollector(store, { zylosDir: os.tmpdir() }, {
    cgroupCollector, readSwap: () => swap,
    readMemorySample: () => ({ memory: { totalBytes: 10_000, availableBytes: 500 }, swapCounters, psiAvg300: 12, pressureLevel: null }),
  });
  const sample = async (counters, expected) => {
    swapCounters = counters;
    await collector.collect();
    const { swap_in_pages, swap_out_pages, memory_psi_avg300 } = collector.getLatestSystemData();
    assert.deepEqual([swap_in_pages, swap_out_pages, memory_psi_avg300], [...expected, 12]);
  };
  await sample({ in: 10, out: 20 }, [null, null]);
  await sample({ in: 30, out: 25 }, [20, 5]);
  await sample({ in: 2, out: 1 }, [null, null]);
  await sample(null, [null, null]);
  await sample({ in: 4, out: 4 }, [null, null]);
  const { current } = hostSeries(store);
  assert.equal(current.swap_used_bytes, swap.usedBytes);
  assert.equal(current.swap_total_bytes, swap.totalBytes);
  rows.length = 0;
  assert.equal(hostSeries(store).current.swap_used_bytes, null);
});


test('macOS vm_stat paging deltas feed the low-memory alert', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'macos-paging-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  let at = 0, vmStatCalls = 0, available = 0.39, ins = 141627, outs = 504277;
  const messages = [];
  const alerting = createHealthAlerts({
    dataDir, now: () => at, readEnabled: () => true,
    sendToOrigin: async content => { messages.push(content); return { ok: true }; },
  });
  const execFile = (bin, args) => {
    if (bin === 'sysctl') {
      assert.deepEqual(args, ['-n', 'kern.memorystatus_vm_pressure_level']);
      return '1\n';
    }
    assert.equal(bin, 'vm_stat');
    vmStatCalls++;
    const freePages = Math.floor(os.totalmem() * available / 16384);
    return `Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: ${freePages}.\nSwapins: ${ins}.\nSwapouts: ${outs}.\n`;
  };
  const collector = new SystemCollector({ insertMetric() {}, upsertSourceHealth() {} }, { zylosDir: dataDir }, {
    readMemorySample: () => readMemorySample({ platform: 'darwin', execFile }),
    readSwap: () => null,
    cgroupCollector: { sample() {}, read: () => ({ cgroup_version: 'none' }) },
  });
  const observe = async (time, expectedDeltas) => {
    at = time;
    const calls = vmStatCalls;
    await collector.collect();
    const sample = collector.getLatestSystemData();
    assert.equal(vmStatCalls, calls + 1);
    assert.equal(sample.memory_pressure_level, 1);
    assert.equal(sample.memory_psi_avg300, null);
    assert.deepEqual([sample.swap_in_pages, sample.swap_out_pages], expectedDeltas);
    await alerting.observeSystem({ ...sample, disk_used_pct: 30 });
  };

  await observe(0, [null, null]);
  for (let time = 30_000; time <= 300_000; time += 30_000) await observe(time, [0, 0]);
  assert.deepEqual(messages, []);
  available = 0.09;
  for (let time = 330_000; time < 600_000; time += 30_000) {
    ins += 2;
    outs += 4;
    await observe(time, [2, 4]);
  }
  assert.deepEqual(messages, []);
  ins += 2;
  outs += 4;
  await observe(600_000, [2, 4]);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /out 4 pages.*macOS memory pressure level 1/);
});


test('container memory alerts use only cgroup pressure and paging', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'container-pressure-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  let at = 0;
  const messages = [];
  const cgroupRoot = path.join(dataDir, 'cgroup');
  const cgroupFiles = {
    'cpu.max': 'max 100000',
    'cpu.stat': 'usage_usec 100',
    'memory.max': '1000000',
    'memory.current': '950000',
    'memory.stat': 'inactive_file 0\npswpin 70\npswpout 80',
    'memory.pressure': 'some avg10=0.00 avg60=0.00 avg300=0.00 total=0',
  };
  const cgroupCollector = createCgroupCollector({ cgroupRoot, now: () => at, readFile: file => {
    assert.equal(path.dirname(file), cgroupRoot);
    const value = cgroupFiles[path.basename(file)];
    if (value === undefined) throw new Error('fixture file not found');
    return value;
  } });
  const collector = new SystemCollector({ insertMetric() {}, upsertSourceHealth() {} }, { zylosDir: dataDir }, {
    cgroupCollector, readSwap: () => null,
    readMemorySample: () => ({
      memory: { totalBytes: 10_000_000, availableBytes: 6_000_000 },
      swapCounters: { in: 100 + at, out: 200 + at }, psiAvg300: 20, pressureLevel: null,
    }),
  });
  const alerting = createHealthAlerts({
    dataDir, now: () => at, readEnabled: () => true,
    sendToOrigin: async content => { messages.push(content); return { ok: true }; },
  });
  for (at = 0; at <= 330_000; at += 30_000) {
    await collector.collect();
    const sample = collector.getLatestSystemData();
    assert.equal(sample.mem_source, 'container');
    assert.equal(sample.mem_used_bytes / sample.mem_total_bytes, 0.95);
    assert.equal(sample.memory_psi_avg300, 0);
    assert.equal(sample.swap_in_pages, at === 0 ? null : 0);
    assert.equal(sample.swap_out_pages, at === 0 ? null : 0);
    await alerting.observeSystem({ ...sample, disk_used_pct: 30 });
    assert.equal(messages.length, 0);
  }
});

test('Dashboard pairs root CPU usage with the root quota in a nested cgroup', () => {
  let now = 0;
  let usage = 0;
  const files = {
    '/proc/self/cgroup': '0::/tenant/worker',
    '/sys/fs/cgroup/cpu.max': '800000 100000',
    '/sys/fs/cgroup/tenant/worker/cpu.max': '100000 100000',
  };
  const collector = createCgroupCollector({ now: () => now, readFile(file) {
    if (file === '/sys/fs/cgroup/cpu.stat') return `usage_usec ${usage}`;
    if (!Object.hasOwn(files, file)) throw new Error('Missing fixture file');
    return files[file];
  } });
  now = 1000;
  usage = 4_000_000;
  collector.sample();
  const snapshot = collector.read();
  assert.equal(snapshot.cpu_limit_cores, 8);
  assert.equal(snapshot.cpu_pct, 50);
});
