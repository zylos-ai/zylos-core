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

test('failure capture is opt-in, keeps full JSON and caps stderr without changing the exit message', async () => {
  const json = JSON.stringify({ result: 'x'.repeat(18 * 1024), is_error: true });
  const script = `
    process.stdout.write(${JSON.stringify(json)});
    process.stderr.write('old' + 'x'.repeat(8192) + 'recent');
    process.exitCode = 7;
  `;
  await assert.rejects(run(script, {}, { outputLimit: 32 * 1024, captureFailure: true }), error => {
    assert.equal(error.message, 'fixture exited with 7');
    assert.equal(error.exitCode, 7);
    assert.equal(error.stdout, json);
    assert.equal(Buffer.byteLength(error.stderrTail), 8192);
    assert.ok(error.stderrTail.endsWith('recent'));
    assert.ok(!error.stderrTail.includes('old'));
    return true;
  });
  await assert.rejects(run(script, {}, { outputLimit: 32 * 1024 }), error =>
    error.message === 'fixture exited with 7' && !Object.hasOwn(error, 'stdout'));
  await assert.rejects(run(script, {}, { captureFailure: true }), /exceeded the output size limit/);
});

test('failure capture keeps selected error events off the success stream', async () => {
  const extra = { stdoutLinePrefix: prefix, stdoutFailureLinePrefixes: ['{"type":"turn.failed"', '{"type":"error"'] };
  const errors = '{"type":"error","message":"event"}\n{"type":"turn.failed","error":{"message":"failed"}}';
  const script = `process.stdout.write(${JSON.stringify(terminal + '\n' + errors)});`;
  assert.equal(await run(script, extra, { captureFailure: true }), terminal + '\n');
  await assert.rejects(run(script + 'process.exitCode = 3;', extra, { captureFailure: true }), error =>
    error.exitCode === 3 && error.stdout === errors);
});
