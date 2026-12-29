import assert from 'node:assert/strict';
import test from 'node:test';
import { handleCoreAction, waitForDashboardRestarts } from '../core-actions.js';
import { loadCoreModule } from '../core-modules.js';

const { SUPPORTED_RUNTIMES, runtimeInstallPolicy } = await loadCoreModule('runtime/descriptors.js');
const { configRestartMessage } = await loadCoreModule('config-restart.js');

test('the switch subprocess reserves installation time only for a missing on-demand CLI', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const runtime = SUPPORTED_RUNTIMES.find(id => runtimeInstallPolicy(id) === 'whenUsed');
  let executable = null;
  let started;
  const ready = new Promise(resolve => { started = resolve; });
  const deadlines = [];
  const response = { ok: false, error: { code: 'AUTH_FAILED' } };
  const body = { runtime, confirmed: true };
  const dependencies = {
    runtimeFor: () => ({ identity: { findExecutable: () => executable } }),
    run(file, args, { timeout }) {
      assert.equal(file, 'zylos');
      assert.deepEqual(args, ['runtime', runtime, '--json', '--no-wait', '--yes']);
      deadlines.push(timeout);
      started();
      if (executable) return response;
      return new Promise(resolve => setTimeout(() => resolve(response), Math.min(timeout, 610_000)));
    },
  };
  const switchRuntime = () => handleCoreAction('switch-runtime', body, {}, dependencies);
  let settled = false;
  const pending = switchRuntime().then(result => {
    settled = true;
    return result;
  });
  await ready;
  t.mock.timers.tick(65_000);
  await Promise.resolve();
  assert.equal(settled, false);
  assert.equal(deadlines[0], 675_000);
  t.mock.timers.tick(545_000);
  assert.deepEqual((await pending).error, response.error);
  executable = '/fixture/bin/runtime';
  assert.deepEqual((await switchRuntime()).error, response.error);
  assert.equal(deadlines[1], 65_000);
});

test('11: background logs each outcome and survives a rejected check', async () => {
  const logs = [];
  let finish, report;
  const complete = new Promise(resolve => { report = resolve; });
  const blocked = new Promise(resolve => { finish = resolve; });
  const data = { waiting: 2, groups: ['chat:blocked', 'chat:error'].map(sessionGroup => ({
    sessionGroup, restart: { status: 'waiting', reason: 'fence_conflict' },
  })) };
  waitForDashboardRestarts(data, 'multi', message => {
    logs.push(message);
    if (logs.length === 2) report();
  }, { loadCore: async () => ({
    configRestartMessage,
    waitForConfigRestart: async ({ sessionGroup }, mode) => {
      assert.equal(mode, 'multi');
      if (sessionGroup === 'chat:error') throw new Error('fixture observation');
      await blocked;
      return { status: 'not_restarted', reason: 'fence_conflict' };
    },
  }) });
  assert.equal(logs.length, 0);
  await new Promise(resolve => setImmediate(resolve));
  assert.match(logs[0], /chat:error.*fixture observation.*Configuration saved/);
  finish();
  await complete;
  assert.match(logs[1], /chat:blocked.*fence_conflict.*Configuration saved/);
});
