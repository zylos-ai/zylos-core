import assert from 'node:assert/strict';
import os from 'node:os';
import { test } from 'node:test';
import { readLinuxMemoryPressure, readSwap, SystemCollector } from '../src/lib/collectors/system-collector.js';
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
  const pressure = () => readLinuxMemoryPressure({ platform: 'linux', readFile });
  assert.deepEqual(pressure(), { swapCounters: { in: 23, out: 47 }, psiAvg300: 10.5 });
  delete contents['/proc/pressure/memory'];
  assert.deepEqual(pressure(), { swapCounters: { in: 23, out: 47 }, psiAvg300: null });
});

test('macOS swap usage is available without reading Linux pressure files', () => {
  const execFile = (bin, args) => {
    assert.equal(bin, 'sysctl');
    assert.deepEqual(args, ['-n', 'vm.swapusage']);
    return 'total = 2.00G  used = 256.00M  free = 1792.00M  (encrypted)';
  };
  assert.deepEqual(readSwap({ platform: 'darwin', execFile }), { totalBytes: 2147483648, usedBytes: 268435456 });
  const pressure = readLinuxMemoryPressure({ platform: 'darwin', readFile: () => assert.fail('unexpected procfs access') });
  assert.deepEqual(pressure, { swapCounters: null, psiAvg300: null });
});

test('collector measures deltas only across comparable samples and publishes swap usage to the host panel API', async () => {
  const rows = [];
  const store = { insertMetric: row => rows.push(row), upsertSourceHealth() {}, queryMetrics: () => rows };
  const cgroupCollector = { sample() {}, read: () => ({ cgroup_version: 'none' }) };
  const swap = { totalBytes: 8000, usedBytes: 4000 };
  let swapCounters = { in: 10, out: 20 };
  const collector = new SystemCollector(store, { zylosDir: os.tmpdir() }, {
    cgroupCollector, readMemory: () => ({ totalBytes: 10_000, availableBytes: 500 }),
    readSwap: () => swap, readLinuxMemoryPressure: () => ({ swapCounters, psiAvg300: 12 }),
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
