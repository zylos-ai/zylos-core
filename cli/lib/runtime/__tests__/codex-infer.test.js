// Uses a synthetic CLI subprocess. Run in the isolated test runner when
// inference preparation, image argv, output limits, or event decoding change.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { infer } from '../codex/infer.js';
import { dream } from '../codex/dream.js';

test('inference keeps terminal events and bounds the answer file', { timeout: 5000 }, async t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-infer-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const executable = path.join(cwd, 'fake-cli');
  fs.writeFileSync(executable, `#!${process.execPath}
console.log(JSON.stringify([{name:'synthetic-mcp'}]));
`, { mode: 0o700 });
  const prepared = await infer.prepare({
    system: 'Instructions', cwd, env: { ...process.env, CODEX_BIN: executable }, model: 'test', effort: 'high',
    messages: [{ role: 'user', parts: [
      { type: 'text', text: 'Literal [image 1]' },
      { type: 'image', index: 1, media_type: 'image/png', data: 'YQ==' },
      { type: 'image', index: 2, media_type: 'image/jpeg', data: 'Yg==' },
    ] }],
  });
  assert.equal(prepared.args.filter(arg => arg === '--json').length, 1);
  assert.equal(prepared.args.at(-2), '--json');
  assert.deepEqual(prepared.args.slice(-6), [
    '-i', path.join(cwd, 'image-1.png'), '-i', path.join(cwd, 'image-2.jpg'), '--json', '-',
  ]);
  assert.equal(prepared.stdin, 'Literal [image 1]\n[image 1]\n[image 2]');
  for (const [file, content] of [['image-1.png', 'a'], ['image-2.jpg', 'b']]) {
    assert.equal(fs.readFileSync(path.join(cwd, file), 'utf8'), content);
    assert.equal(fs.statSync(path.join(cwd, file)).mode & 0o777, 0o600);
  }
  assert.equal(Object.hasOwn(prepared, 'stdoutLinePrefix'), false);
  assert.ok(prepared.args.some(arg => arg === 'mcp_servers={"synthetic-mcp"={enabled=false}}'));
  const answer = prepared.args[prepared.args.indexOf('--output-last-message') + 1];
  fs.writeFileSync(answer, 'ok');
  // Event types and fatal-error semantics:
  // https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/exec/src/exec_events.rs
  const complete = JSON.stringify({ type: 'turn.completed',
    usage: { input_tokens: 12, cached_input_tokens: 8, output_tokens: 6 } });
  assert.deepEqual(prepared.decode(complete), {
    text: 'ok', usage: { input_tokens: 12, output_tokens: 6 }, entries: dream.decodeUsage(complete, 'test'),
  });
  // Also exercise the checked-in CLI capture with its full JSONL event stream.
  const captured = fs.readFileSync(new URL('./fixtures/codex-0.166.0-3cmds-stdout.jsonl', import.meta.url), 'utf8');
  const capturedCompletion = captured.trimEnd().split('\n').at(-1);
  assert.deepEqual(prepared.decode(captured), {
    text: 'ok', usage: { input_tokens: 71903, output_tokens: 102 },
    entries: dream.decodeUsage(capturedCompletion, 'test'),
  });
  for (const type of ['turn.failed', 'error']) {
    assert.throws(() => prepared.decode(JSON.stringify({ type }) + '\n' + complete));
  }
  assert.throws(() => prepared.decode('{"type":"turn.started"}'));
  assert.throws(() => prepared.decode('{"type":"turn.completed"}'));
  fs.truncateSync(answer, 4 * 1024 * 1024 + 1);
  assert.throws(() => prepared.decode(complete));
});
