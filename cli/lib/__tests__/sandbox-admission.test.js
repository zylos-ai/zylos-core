import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { assertComponentAdmission, upgradeTransactionPath, withComponentAdmission } from '../sandbox/admission.js';
import { readBootId, readProcStat } from '../sandbox/run-record.js';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'component-admission-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('ordinary operations are blocked and only the selected coordinator run can enter', {
  skip: process.platform !== 'linux',
}, t => {
  const root = fixture(t);
  const name = 'component';
  assert.doesNotThrow(() => assertComponentAdmission(root, name));
  const file = upgradeTransactionPath(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const owner = {
    ownerPid: process.pid, bootId: readBootId(), ownerPidStartTime: readProcStat(process.pid).startTime,
    phase: 'probing', opId: 'upgrade', runId: 'probe',
  };
  fs.writeFileSync(file, JSON.stringify(owner), { mode: 0o600 });
  assert.throws(() => assertComponentAdmission(root, name), { code: 'UPGRADE_IN_PROGRESS', status: 409 });
  assert.throws(() => assertComponentAdmission(root, name, 'upgrade', { parentPid: process.pid, id: 'other' }),
    { code: 'UPGRADE_IN_PROGRESS' });
  assert.throws(() => assertComponentAdmission(root, name, 'upgrade', { parentPid: process.ppid, id: 'probe' }),
    { code: 'UPGRADE_IN_PROGRESS' });
  assert.deepEqual(assertComponentAdmission(root, name, 'upgrade', { parentPid: process.pid, id: 'probe' }), owner);
  fs.writeFileSync(file, JSON.stringify({ ...owner, ownerPidStartTime: '1' }));
  assert.throws(() => assertComponentAdmission(root, name, 'upgrade', { parentPid: process.pid, id: 'probe' }),
    { code: 'UPGRADE_IN_PROGRESS' });
});

test('admission critical section excludes other processes and releases the lock on error', {
  skip: process.platform !== 'linux' || !fs.existsSync('/usr/bin/flock'),
}, t => {
  const root = fixture(t);
  const attempt = () => spawnSync('/usr/bin/flock', ['-xn', path.join(root, 'sandbox/admission/component.lock'), 'true']);
  assert.throws(() => withComponentAdmission(root, 'component', () => {
    assert.equal(attempt().status, 1);
    throw new Error('operation failed');
  }), /operation failed/);
  assert.equal(attempt().status, 0);
});
