import assert from 'node:assert/strict';
import { test } from 'node:test';
import { shardProcessExited } from '../shard-results.js';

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
