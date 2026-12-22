import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const assembler = new URL('../assembler.mjs', import.meta.url);

test('imports the assembler when argv[1] is not a file', t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'assembler-import-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));

  const result = spawnSync(process.execPath, [
    '--input-type=module', '-e', `await import(${JSON.stringify(assembler.href)})`, '--', 'not-a-path',
  ], { cwd, encoding: 'utf8', timeout: 5000 });

  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
});

test('assembles instructions when run directly', t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'assembler-cli-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.writeFileSync(path.join(cwd, 'system.md'), 'System instructions\n');
  fs.writeFileSync(path.join(cwd, 'user.md'), 'User instructions\n');

  const result = spawnSync(process.execPath, [
    fileURLToPath(assembler), '--system', 'system.md', '--user', 'user.md', '--output', 'AGENTS.md',
  ], { cwd, encoding: 'utf8', timeout: 5000 });

  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.match(fs.readFileSync(path.join(cwd, 'AGENTS.md'), 'utf8'), /System instructions\n\nUser instructions\n$/);
});
