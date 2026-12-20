import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { markShardEmitted, shardHasEmitted, shardProcessExited } from '../shard-results.js';

test('a reused PID identifies a different process even when the PID is live', () => {
  const kill = (pid, signal) => {
    assert.equal(pid, 42);
    assert.equal(signal, 0);
  };
  const registration = { pid: 42, start: '1000' };
  assert.equal(shardProcessExited(registration, { kill, readStart: () => '1001' }), true);
  assert.equal(shardProcessExited(registration, { kill, readStart: () => '1000' }), false);
  assert.equal(shardProcessExited(registration, { kill, readStart: () => null }), false);
});

test('an output marker belongs only to its trigger and matching receipt', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'shard-emitted-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const registration = { directory, source: 'startup', name: 'references', receipt: 'current' };
  assert.equal(shardHasEmitted(registration), false);
  markShardEmitted({ ...registration, receipt: 'previous' });
  assert.equal(shardHasEmitted(registration), false);
  markShardEmitted(registration);
  assert.equal(shardHasEmitted(registration), true);
  assert.equal(shardHasEmitted({ ...registration, source: 'resume' }), false);
});
