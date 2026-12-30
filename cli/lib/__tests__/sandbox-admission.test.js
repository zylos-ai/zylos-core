import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { configLockArgs } from '../config-lock.js';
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

test('macOS admission waits for the inherited Perl lock and releases it on return or throw', {
  skip: !['linux', 'darwin'].includes(process.platform) || !fs.existsSync('/usr/bin/perl'),
}, t => {
  const root = fixture(t);
  const name = 'component';
  const options = { platform: 'darwin' };
  const admissionUrl = new URL('../sandbox/admission.js', import.meta.url).href;
  const attempt = () => {
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { withComponentAdmission } from ${JSON.stringify(admissionUrl)};
      try {
        withComponentAdmission(process.argv[1], 'component', () => {
          console.log('entered');
        }, { platform: 'darwin' });
      } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
      }
    `, root], { encoding: 'utf8', timeout: 12000, killSignal: 'SIGKILL' });
    assert.ifError(child.error);
    return child;
  };
  const assertCanEnter = () => {
    const child = attempt();
    assert.equal(child.status, 0, child.stderr);
    assert.equal(child.stdout.trim(), 'entered');
  };

  assert.equal(withComponentAdmission(root, name, () => {
    // This callback has acquired the lock. Keep it held until the contender
    // exits, so its entire two-second acquisition budget overlaps the holder.
    const contender = attempt();
    assert.equal(contender.status, 1);
    assert.equal(contender.stderr.trim(), 'Timed out waiting for the component admission lock');
    assert.equal(contender.stdout, '');
    return 'finished';
  }, options), 'finished');
  assertCanEnter();

  assert.throws(() => withComponentAdmission(root, name, () => {
    throw new Error('operation failed');
  }, options), /operation failed/);
  assertCanEnter();
});

test('macOS admission supplies a bounded Perl command and rejects lock failures before writing', {
  skip: !fs.existsSync('/usr/bin/perl'),
}, t => {
  const root = fixture(t);
  const name = 'component';
  const operation = () => assert.fail('admission callback ran without the lock');
  const capability = { backend: 'macos-perl', executable: '/usr/bin/perl' };
  const deadline = { timeout: 5000, killSignal: 'SIGKILL' };

  for (const [result, message] of [
    [{ status: 75 }, 'Timed out waiting for the component admission lock'],
    [{ error: { code: 'ETIMEDOUT' } }, 'Component admission lock helper timed out'],
    [{ error: { code: 'ENOENT' } }, 'Component admission lock helper failed'],
    [{ status: 73 }, 'Component admission lock helper failed'],
  ]) {
    const calls = [];
    let inheritedFd;
    const spawn = (command, args, options) => {
      calls.push({ command, args, options });
      if (calls.length === 1) return { status: 0 };
      inheritedFd = options.stdio[3];
      assert.ok(fs.fstatSync(inheritedFd).isFile());
      return result;
    };
    assert.throws(() => withComponentAdmission(root, name, operation, { platform: 'darwin', spawn }), { message });
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0].options, { stdio: 'ignore', ...deadline });
    assert.deepEqual(calls[1], {
      command: '/usr/bin/perl',
      args: configLockArgs(capability, 2000, ['/usr/bin/true']),
      options: { stdio: ['ignore', 'ignore', 'pipe', inheritedFd], ...deadline },
    });
    assert.throws(() => fs.fstatSync(inheritedFd), { code: 'EBADF' });
  }

  let probeCalls = 0;
  assert.throws(() => withComponentAdmission(root, name, operation, {
    platform: 'darwin',
    spawn() {
      probeCalls++;
      return { error: { code: 'ETIMEDOUT' } };
    },
  }), { message: 'Component admission lock unavailable on macOS' });
  assert.equal(probeCalls, 1);
});

test('component admission refuses unsupported platforms before writing', t => {
  const root = fixture(t);
  assert.throws(() => withComponentAdmission(root, 'component', () => {
    assert.fail('admission callback ran on an unsupported platform');
  }, { platform: 'win32' }), { message: 'Component admission locking is unsupported on win32' });
  assert.deepEqual(fs.readdirSync(root), []);
});
