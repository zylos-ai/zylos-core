import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLauncherProcessReader } from '../launcher-process.js';

const sameStart = 'Thu Dec 24 11:00:00 2026';
const differentStart = 'Thu Dec 24 11:00:01 2026';
const identity = { bootId: '123.456', pid: 1234, startedAt: sameStart };
const cases = [
  { name: 'a different boot identifies a dead launcher without probing its PID', bootId: '122.456', status: 'dead', probesPid: false, readsStart: false },
  { name: 'ESRCH proves the PID is absent', killCode: 'ESRCH', status: 'dead', readsStart: false },
  { name: 'EPERM still compares the start time', killCode: 'EPERM', output: differentStart, status: 'dead' },
  { name: 'matching start time identifies the live launcher', output: sameStart, status: 'alive' },
  { name: 'a new start time identifies a reused PID', output: differentStart, status: 'dead' },
  { name: 'ps exit 1 after the PID probe leaves identity unknown', psError: Object.assign(new Error('ps exited'), { status: 1 }), status: 'unknown' },
  { name: 'malformed start time leaves identity unknown', output: 'unexpected output', status: 'unknown' },
];

for (const { name, killCode, output, status, psError, bootId = identity.bootId, probesPid = true, readsStart = true } of cases) {
  test('macOS launcher process: ' + name, () => {
    let probes = 0;
    let reads = 0;
    const reader = createLauncherProcessReader({
      platform: 'darwin',
      kill(pid, signal) {
        probes++;
        assert.equal(pid, identity.pid);
        assert.equal(signal, 0);
        if (killCode) throw Object.assign(new Error(killCode), { code: killCode });
      },
      execute(file, args, options) {
        if (file === '/usr/sbin/sysctl') return '{ sec = 123, usec = 456 } Thu Jan  1 00:02:03 1970\n';
        reads++;
        assert.equal(file, '/bin/ps');
        assert.deepEqual(args, ['-o', 'lstart=', '-p', String(identity.pid)]);
        assert.equal(options.env.LC_ALL, 'C');
        if (psError) throw psError;
        return output + '\n';
      },
    });
    assert.equal(reader.status({ ...identity, bootId }), status);
    assert.equal(probes, Number(probesPid));
    assert.equal(reads, Number(readsStart));
    if (status === 'alive') assert.deepEqual(reader.identity(identity.pid), identity);
  });
}
