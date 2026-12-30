import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createComponentRoutes } from '../routes.js';

const oldStart = Date.parse('2026-01-03T10:00:00.000Z');
const newStart = Date.parse('2026-01-03T11:00:00.000Z');
const snapshotEntry = (name, status = 'online') => ({ name, pm2_env: { status, pm_uptime: oldStart } });

function harness(t, info, snapshot, failed = []) {
  const zylosDir = fs.mkdtempSync(path.join(os.tmpdir(), 'component-service-'));
  t.after(() => fs.rmSync(zylosDir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(zylosDir, '.zylos'));
  fs.writeFileSync(path.join(zylosDir, '.zylos', 'components.json'), JSON.stringify(Object.fromEntries(
    Object.keys(info).map(name => [name, { version: '1.0.0' }]),
  )));

  const calls = [];
  const handleRoute = createComponentRoutes({
    auth: { resolveAuthContext: () => ({ kind: 'cookie' }) },
    zylosDir,
    loadCore: async () => ({
      packageRoot: zylosDir,
      parseSkillMd: dir => ({ frontmatter: { lifecycle: { service: { name: `worker-${path.basename(dir)}` } } } }),
    }),
    readProcesses: async () => snapshot,
    execute: async (file, args) => {
      calls.push([file, ...args]);
      const name = args[1];
      const stdout = JSON.stringify(info[name]);
      if (failed.includes(name)) throw Object.assign(new Error('info exited nonzero'), { stdout });
      return { stdout };
    },
    log: () => {},
  });

  async function get(pathname) {
    const res = {
      setHeader() {},
      getHeader() {},
      writeHead(status) { this.status = status; },
      end(body) { this.body = JSON.parse(body); },
    };
    const url = new URL(pathname, 'http://dash.test');
    assert.equal(await handleRoute({ method: 'GET' }, res, url), true);
    assert.equal(res.status, 200);
    return res.body;
  }

  return { get, calls };
}

test('component detail uses the online start time from info over the older snapshot', async t => {
  const { get } = harness(t, {
    a: { name: 'a', service: { name: 'worker-a', status: 'online', uptime: newStart } },
  }, [snapshotEntry('worker-a')]);

  const { service } = await get('/api/components/a');
  assert.deepEqual(service, { name: 'worker-a', status: 'online', uptimeSince: '2026-01-03T11:00:00.000Z' });
});

test('component detail reports a live stopped service without a start time', async t => {
  const { get } = harness(t, {
    a: { name: 'a', service: { name: 'worker-a', status: 'stopped', uptime: newStart } },
  }, [snapshotEntry('worker-a')]);

  const { service } = await get('/api/components/a');
  assert.deepEqual(service, { name: 'worker-a', status: 'stopped', uptimeSince: null });
});

test('component detail uses the snapshot when info omits the status', async t => {
  const { get } = harness(t, {
    a: { name: 'a', service: { name: 'worker-a' } },
  }, [snapshotEntry('worker-a')]);

  const { service } = await get('/api/components/a');
  assert.deepEqual(service, { name: 'worker-a', status: 'online', uptimeSince: '2026-01-03T10:00:00.000Z' });
});

test('component list pairs live status and local changes from one info call per row', async t => {
  const { get, calls } = harness(t, {
    a: { name: 'a', service: { name: 'worker-a', status: 'stopped' }, changes: { modified: 1, deleted: 2 } },
    b: { name: 'b', service: { name: 'worker-b', status: 'online' }, changes: { modified: 4, deleted: 1 } },
  }, [snapshotEntry('worker-a'), snapshotEntry('worker-b', 'stopped')]);

  const { items } = await get('/api/components');
  const rows = Object.fromEntries(items.map(({ name, service, localChanges }) => [name, { service, localChanges }]));
  assert.deepEqual(rows, {
    a: { service: { name: 'worker-a', status: 'stopped' }, localChanges: 3 },
    b: { service: { name: 'worker-b', status: 'online' }, localChanges: 5 },
  });
  assert.deepEqual(calls.toSorted(), [['zylos', 'info', 'a', '--json'], ['zylos', 'info', 'b', '--json']]);
});

test('component list uses the snapshot for missing, failed or mismatched info status', async t => {
  const { get } = harness(t, {
    b: { name: 'b', service: { name: 'worker-b' } },
    c: { name: 'c', service: { name: 'worker-c', status: 'stopped' }, changes: { modified: 3, deleted: 1 } },
    d: { name: 'd', service: { name: 'different-worker-d', status: 'stopped' }, changes: { modified: 2, deleted: 1 } },
    e: { name: 'another-component', service: { name: 'worker-e', status: 'stopped' }, changes: { modified: 4, deleted: 1 } },
  }, ['worker-b', 'worker-c', 'worker-d', 'worker-e', 'unowned-worker', 'zylos-dashboard'].map(name => snapshotEntry(name)), ['c']);

  const { items, unowned } = await get('/api/components');
  const rows = Object.fromEntries(items.map(({ name, service, localChanges }) => [name, { service, localChanges }]));
  assert.deepEqual(rows, {
    b: { service: { name: 'worker-b', status: 'online' }, localChanges: null },
    c: { service: { name: 'worker-c', status: 'online' }, localChanges: null },
    d: { service: { name: 'worker-d', status: 'online' }, localChanges: 3 },
    e: { service: { name: 'worker-e', status: 'online' }, localChanges: 5 },
  });
  assert.deepEqual(unowned.services, [{ name: 'unowned-worker', status: 'online' }]);
});
