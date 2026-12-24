import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { infer } from '../agy/infer.js';
import { dream } from '../agy/dream.js';

test('text inference reuses the isolated invocation and rejects images', t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-infer-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const input = { system: 'Instructions', cwd, env: { GEMINI_API_KEY: 'synthetic' }, model: 'test' };
  const user = { role: 'user', parts: [{ type: 'text', text: 'Question' }] };
  const prepared = infer.prepare({ ...input, messages: [user,
    { role: 'assistant', parts: [{ type: 'text', text: 'Answer' }] }] });
  assert.equal(infer.vision, false);
  assert.equal(JSON.parse(prepared.stdin).message.content, 'User: Question\n\nAssistant: Answer');
  assert.notEqual(prepared.env.HOME, os.homedir());
  const stdout = fs.readFileSync(new URL('./fixtures/agy-dream-stream-success.ndjson', import.meta.url), 'utf8');
  assert.deepEqual(prepared.decode(stdout), {
    text: '{"codeword":"PELICAN-77","steps":["1499"]}\n',
    usage: { input_tokens: 49428, output_tokens: 281 },
    entries: dream.decodeUsage(stdout, 'test'),
  });
  assert.throws(() => infer.prepare({ ...input, messages: [{ role: 'user', parts: [{ type: 'image' }] }] }));
});

test('inference rejects a successful terminal event without a string response', t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-infer-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const prepared = infer.prepare({ messages: [], cwd, env: { GEMINI_API_KEY: 'synthetic' }, model: 'test' });
  const terminal = { event: 'result', result: { status: 'SUCCESS',
    usage: { input_tokens: 12, output_tokens: 4 } } };
  assert.throws(() => prepared.decode(JSON.stringify(terminal)), /Invalid inference output/);
});

test('local inference sign-in uses an API key or the credential files inference copies', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-infer-auth-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { HOME: home };
  assert.equal(await infer.localSignIn({ env }), 'signed_out');
  assert.equal(await infer.localSignIn({ env: { ...env, GEMINI_API_KEY: 'synthetic' } }), 'signed_in');
  const file = path.join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'synthetic');
  assert.equal(await infer.localSignIn({ env }), 'signed_in');
  assert.deepEqual(infer.modelEfforts('orchestrator-custom:provider/model', ['high']), []);
  assert.deepEqual(infer.modelEfforts('gemini-helium', ['high']), ['high']);
});
