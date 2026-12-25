import test from 'node:test';
import assert from 'node:assert/strict';
import { runModel } from '../run-model.js';

const prefix = '{"type":"turn.completed"';
const terminal = prefix + ',"usage":{"input_tokens":7,"output_tokens":2}}';
const options = { timeout: 5000, outputLimit: 256, label: 'fixture' };
const run = (script, extra = {}, overrides = {}) => runModel(process.execPath,
  { args: ['-e', script], env: process.env, ...extra }, { ...options, ...overrides });

test('filtered stdout discards oversized lines and retains split terminal records', async () => {
  const out = await run(`
    process.stdout.write('{"type":"item.completed","output":"' + 'x'.repeat(1024 * 1024) + '"}\\n');
    process.stdout.write(${JSON.stringify(terminal.slice(0, 8))});
    setTimeout(() => process.stdout.write(${JSON.stringify(terminal.slice(8))}), 20);
  `, { stdoutLinePrefix: prefix });
  assert.equal(out, terminal);
  const bounded = await run(`
    process.stdout.write(${JSON.stringify(prefix + ',"extra":"')} + 'x'.repeat(64 * 1024) + '"}\\n');
    process.stdout.write(${JSON.stringify(terminal)});
  `, { stdoutLinePrefix: prefix }, { outputLimit: 128 * 1024 });
  assert.equal(Buffer.byteLength(bounded), Buffer.byteLength(terminal));
  assert.equal(bounded, terminal);
  assert.equal(await run('process.stdout.write("unrelated\\n")', { stdoutLinePrefix: prefix }), '');
});

test('filtered output limit applies to retained records, and unfiltered calls retain exact output', async () => {
  await assert.rejects(run(`process.stdout.write(${JSON.stringify(terminal + '\n')}.repeat(10))`,
    { stdoutLinePrefix: prefix }), /exceeded the output size limit/);
  await assert.rejects(run('process.stdout.write("x".repeat(300))'), /exceeded the output size limit/);
  assert.equal(await run('process.stdout.write("α\\nβ")'), 'α\nβ');
});

test('filtering preserves timeout, cancellation and nonzero exit failures', async () => {
  await assert.rejects(run('setInterval(() => {}, 1000)', { stdoutLinePrefix: prefix }, { timeout: 80 }), /timed out/);
  await assert.rejects(run('process.exit(7)', { stdoutLinePrefix: prefix }), /exited with 7/);
  const controller = new AbortController();
  const pending = run('setInterval(() => {}, 1000)', { stdoutLinePrefix: prefix }, { signal: controller.signal });
  controller.abort(new Error('cancelled fixture'));
  await assert.rejects(pending, /cancelled fixture/);
});
