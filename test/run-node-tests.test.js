import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const runner = fileURLToPath(new URL('../scripts/run-node-tests.js', import.meta.url));

test('--list writes every default test path to a pipe', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'node-test-list-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // Make the output larger than the pipe buffer even when the reader is fast.
  const directory = path.join('test', ...Array(6).fill('a'.repeat(180)));
  fs.mkdirSync(path.join(root, directory), { recursive: true });
  const expected = Array.from({ length: 1024 }, (_, index) =>
    path.join(directory, `${String(index).padStart(4, '0')}.test.js`));
  for (const file of expected) fs.writeFileSync(path.join(root, file), '');
  fs.writeFileSync(path.join(root, directory, 'excluded.slow.test.js'), '');

  const output = execFileSync(process.execPath, [runner, '--list'], {
    cwd: root,
    env: { ...process.env, ZYLOS_SLOW_TESTS: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    maxBuffer: 2 * 1024 * 1024,
    timeout: 5000,
  });
  const lines = output.trimEnd().split('\n');
  assert.equal(lines.length, expected.length, 'the pipe must receive the full default list');
  assert.deepEqual(lines, expected);
});
