import { upgradeRestartState } from '../../../test/helpers/upgrade-restart-state.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { defaultProfile } from '../../../skills/dashboard/public/js/wb/sandbox-profile.js';
import { assertComponentAdmission, upgradeTransactionPath } from '../sandbox/admission.js';
import { advance, begin, claim, expire, read } from '../sandbox/component-operation.js';
import { runComponentOperationWorker } from '../sandbox/component-operation-worker.js';
import { updateSandboxProfile } from '../sandbox/profile-control.js';
import { requestHostUpgrade } from '../sandbox/host-upgrade-request.js';

const name = 'demo';
const request = { approval: 'approved-digest', decline: ['domain:*'] };
const input = { kind: 'switch', opId: 'switch-first', initiator: 'dashboard', phase: 'pending', request };

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'operation-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'sandbox/operations/demo.json');
  const seed = patch => fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file)), ...patch }));
  const profile = changes => {
    const file = path.join(root, 'sandbox/profiles/components/demo.json');
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, JSON.stringify({ ...defaultProfile(name), ...changes }), { mode: 0o600 });
  };
  return { root, file, seed, profile };
}

test('the private record is read and replaced under component admission', t => {
  const { root, file } = fixture(t);
  const lock = path.join(root, 'sandbox/admission/demo.lock');
  const originalRead = fs.readFileSync;
  const originalRename = fs.renameSync;
  let reads = 0, writes = 0;
  const assertHeld = () => {
    const attempt = spawnSync('/usr/bin/flock', ['-n', lock, '/bin/true']);
    assert.equal(attempt.status, 1);
  };
  t.mock.method(fs, 'readFileSync', (source, ...args) => {
    if (source === file) { reads += 1; assertHeld(); }
    return originalRead(source, ...args);
  });
  t.mock.method(fs, 'renameSync', (source, destination) => {
    if (destination === file) { writes += 1; assertHeld(); }
    return originalRename(source, destination);
  });
  const record = begin(root, name, input);
  assert.equal(reads, 1);
  assert.equal(writes, 1);
  assert.deepEqual(JSON.parse(originalRead(file, 'utf8')), record);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), [path.basename(file)]);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
});

test('a failed record rename preserves the original record and removes the temporary file', t => {
  const { root, file } = fixture(t);
  begin(root, name, input);
  const before = fs.readFileSync(file, 'utf8');
  const renameError = Object.assign(new Error('Record rename failed'), { code: 'EACCES' });
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (source, destination) => {
    if (destination === file) throw renameError;
    return rename(source, destination);
  });

  assert.throws(() => claim(root, name, input.opId), error => error === renameError);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), [path.basename(file)]);
});

test('Core upgrade admission refuses a new operation and preserves the previous record', t => {
  const { root, file } = fixture(t);
  begin(root, name, input);
  expire(root, name, input.opId);
  const before = fs.readFileSync(file, 'utf8');
  const marker = path.join(root, '.zylos/upgrade/active.json');
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  fs.writeFileSync(marker, '{}');
  assert.throws(() => begin(root, name, { ...input, opId: 'switch-new' }), {
    code: 'UPGRADE_IN_PROGRESS', phase: 'install',
  });
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

test('pending Core restarts prevent a new operation record until cleared', t => {
  const { root, file } = fixture(t);
  const clear = upgradeRestartState(root);
  assert.throws(() => begin(root, name, input), {
    code: 'UPGRADE_IN_PROGRESS', phase: 'restart', waiting: 2,
  });
  assert.equal(fs.existsSync(file), false);
  clear();
  assert.equal(begin(root, name, input).opId, input.opId);
  assert.equal(read(root, name).opId, input.opId);
});

test('claim and expiry accept only the pending operation with the matching ID', async t => {
  const { root } = fixture(t);
  begin(root, name, input);
  assert.equal(claim(root, name, 'switch-other'), null);
  assert.equal(expire(root, name, 'switch-other'), null);
  assert.equal(expire(root, name, input.opId).failure, 'SWITCH_START_FAILED');
  assert.equal(claim(root, name, input.opId), null);
  await runComponentOperationWorker(root, name, input.opId, { execute: () => assert.fail('Expired operation ran') });
  const next = { ...input, opId: 'switch-next' };
  begin(root, name, next);
  assert.equal(claim(root, name, next.opId).phase, 'preparing');
  assert.equal(expire(root, name, next.opId), null);
  assert.equal(read(root, name).phase, 'preparing');
});

test('stale pending operations stop blocking a replacement even if Dashboard is alive', t => {
  const { root, seed } = fixture(t);
  begin(root, name, input);
  seed({ startedAt: new Date(Date.now() - 31_000).toISOString() });
  assert.equal(read(root, name).status, 'interrupted');
  assert.equal(begin(root, name, { ...input, opId: 'switch-new' }).opId, 'switch-new');
  assert.equal(claim(root, name, input.opId), null);
});

test('the owner identity includes the boot, PID and start time', t => {
  for (const stale of [
    { bootId: 'previous-boot' },
    { ownerPid: 2_147_483_647 },
    { ownerPidStartTime: '0' },
  ]) {
    const { root, seed } = fixture(t);
    begin(root, name, input);
    assert.equal(read(root, name).status, 'running');
    seed(stale);
    assert.equal(read(root, name).status, 'interrupted');
    assert.equal(begin(root, name, { ...input, opId: 'switch-new' }).opId, 'switch-new');
  }
});

test('live and recovering records block begin without modifying the record', t => {
  for (const marker of [null, '.json', '.restart']) {
    const { root, seed, file } = fixture(t);
    begin(root, name, input);
    if (marker) {
      seed({ bootId: 'previous-boot' });
      const txn = upgradeTransactionPath(root, name);
      fs.mkdirSync(path.dirname(txn));
      fs.writeFileSync(txn.slice(0, -5) + marker, JSON.stringify({ opId: input.opId }));
    }
    const before = fs.readFileSync(file, 'utf8');
    assert.equal(read(root, name).status, marker ? 'recovering' : 'running');
    assert.throws(() => begin(root, name, { ...input, opId: 'switch-new' }), { code: 'operation_in_progress', status: 409 });
    assert.equal(fs.readFileSync(file, 'utf8'), before);
  }
});

test('an unrelated upgrade does not make an old switch appear to be recovering', t => {
  const { root, profile, seed } = fixture(t);
  begin(root, name, input);
  seed({ phase: 'switching', bootId: 'previous-boot' });
  const transaction = upgradeTransactionPath(root, name);
  const receipt = transaction.slice(0, -5) + '.restart';
  fs.mkdirSync(path.dirname(transaction));
  const unrelated = JSON.stringify({ opId: 'upgrade-other' });
  fs.writeFileSync(transaction, unrelated);
  assert.equal(read(root, name).status, 'interrupted');
  assert.throws(() => assertComponentAdmission(root, name), { code: 'UPGRADE_IN_PROGRESS' });

  fs.renameSync(transaction, receipt);
  profile({ enabled: true });
  assert.equal(read(root, name).status, 'switched');
  assert.doesNotThrow(() => assertComponentAdmission(root, name));
});

test('the profile resolves completed and contradictory records', t => {
  const { root, profile, seed } = fixture(t);
  begin(root, name, input);
  seed({ phase: 'switching', bootId: 'previous-boot' });
  profile({ enabled: true });
  assert.equal(read(root, name).status, 'switched');
  advance(root, name, input.opId, { phase: 'failed' });
  assert.equal(read(root, name), null);
  advance(root, name, input.opId, { phase: 'failed', failure: 'SWITCH_FAILED', rollback: 'failed' });
  const failed = read(root, name);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.rollback, 'failed');
  advance(root, name, input.opId, { phase: 'switched', failure: null, rollback: 'none' });
  profile({ enabled: false });
  assert.equal(read(root, name), null);
});

test('profile writes and host upgrades reject active operations while admitting the switch itself', async t => {
  const { root, profile, seed } = fixture(t);
  fs.mkdirSync(path.join(root, '.zylos'));
  fs.writeFileSync(path.join(root, '.zylos/components.json'), '{"demo":{}}');
  profile({ enabled: false, autoUpgrade: true });
  begin(root, name, input);
  assert.doesNotThrow(() => assertComponentAdmission(root, name, undefined, { operationId: input.opId }));
  const rejected = { code: 'operation_in_progress', status: 409 };
  await assert.rejects(updateSandboxProfile(root, name, { autoUpgrade: false }), rejected);
  const launch = t.mock.fn(() => { throw new Error('launcher invoked'); });
  const upgrade = () => requestHostUpgrade(name, { root, launch, checkLock: () => ({ locked: false }) });
  await assert.rejects(upgrade(), rejected);
  assert.equal(launch.mock.callCount(), 0);
  seed({ bootId: 'previous-boot' });
  await assert.rejects(upgrade(), /launcher invoked/);
  advance(root, name, input.opId, { phase: 'failed' });
  await assert.rejects(upgrade(), /launcher invoked/);
  assert.equal(launch.mock.callCount(), 2);
});

test('the worker uses the recorded request and reports failed rollback or remaining paused tasks', async t => {
  for (const [rollback, pausedTasks, code] of [
    ['none'], ['succeeded'], ['failed', undefined, 'SANDBOX_SWITCH_ROLLBACK_FAILED'],
    ['succeeded', ['task-1'], 'SANDBOX_SWITCH_TASKS_PAUSED'],
  ]) {
    const { root } = fixture(t);
    begin(root, name, input);
    const error = Object.assign(new Error('Switch failed'), { rollback, pausedTasks });
    const notify = t.mock.fn(async () => {});
    await assert.rejects(runComponentOperationWorker(root, name, input.opId, {
      execute: async (dir, component, approval, decline, options) => {
        assert.equal(dir, root);
        assert.equal(component, name);
        assert.equal(approval, request.approval);
        assert.deepEqual(decline, request.decline);
        assert.equal(options.initiator, 'dashboard');
        assert.equal(options.opId, input.opId);
        throw error;
      },
      notify,
    }), thrown => thrown === error);
    assert.equal(notify.mock.callCount(), code ? 1 : 0);
    if (code) {
      assert.deepEqual(notify.mock.calls[0].arguments[0], {
        name, code, rollback, ...(pausedTasks && { pausedTasks }),
      });
    }
  }
});

test('the worker logs notification failure and rethrows the original switch error', async t => {
  const { root } = fixture(t);
  begin(root, name, input);
  const error = Object.assign(new Error('Switch failed'), { rollback: 'failed' });
  const notify = t.mock.fn(async () => { throw new Error('Notification failed'); });
  const log = t.mock.fn();
  await assert.rejects(runComponentOperationWorker(root, name, input.opId, {
    execute: async () => { throw error; },
    notify,
    log,
  }), thrown => thrown === error);
  assert.equal(notify.mock.callCount(), 1);
  assert.deepEqual(log.mock.calls.map(call => call.arguments), [['Sandbox switch rollback failure notification failed']]);
});
