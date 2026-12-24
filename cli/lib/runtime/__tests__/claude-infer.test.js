import assert from 'node:assert/strict';
import test from 'node:test';
import { infer } from '../claude/infer.js';
import { dream } from '../claude/dream.js';

test('streaming inference preserves image order and folds all model usage', () => {
  const text = { type: 'text', text: 'Literal [image 1]' };
  const image = (index, media_type) => ({ type: 'image', index, media_type, data: 'YQ==' });
  const prepared = infer.prepare({
    system: 'Instructions', messages: [
      { role: 'user', parts: [text, image(1, 'image/png'), image(2, 'image/jpeg')] },
      { role: 'assistant', parts: [{ type: 'text', text: 'Answer' }] },
    ], env: {}, model: 'test', effort: 'high',
  });
  assert.deepEqual(JSON.parse(prepared.stdin).message.content, [
    { type: 'text', text: 'User:' }, text,
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'YQ==' } },
    { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'YQ==' } },
    { type: 'text', text: 'Assistant:' }, { type: 'text', text: 'Answer' },
  ]);
  const terminal = { type: 'result', subtype: 'success', is_error: false, result: 'done' };
  const result = JSON.stringify({ ...terminal, modelUsage: {
    first: { inputTokens: 2, outputTokens: 1, cacheCreationInputTokens: -1, cacheReadInputTokens: 3 },
    second: { inputTokens: 7, outputTokens: 4, cacheCreationInputTokens: 5 },
  } });
  assert.deepEqual(prepared.decode(result), {
    text: 'done', usage: { input_tokens: 17, output_tokens: 5 }, entries: dream.decodeUsage(result, 'test'),
  });
  for (const input_tokens of [undefined, -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => prepared.decode(JSON.stringify({ ...terminal, usage: { input_tokens, output_tokens: 0 } })));
  }
  assert.throws(() => prepared.decode(JSON.stringify({
    ...terminal, usage: { input_tokens: Number.MAX_SAFE_INTEGER, output_tokens: 1, cache_read_input_tokens: 1 },
  })));
  assert.throws(() => prepared.decode(JSON.stringify({ ...terminal, subtype: 'error_during_execution' })));
});

test('inference omits the effort flag when effort is unspecified', () => {
  const prepared = infer.prepare({
    messages: [{ role: 'user', parts: [{ type: 'text', text: 'Question' }] }], env: {}, model: 'test',
  });
  assert.equal(prepared.args.includes('--effort'), false);
  assert.equal(prepared.args.includes(undefined), false);
});

test('inference supplies a user content block for system-only requests', () => {
  const prepared = infer.prepare({ system: 'Instructions', messages: [], env: {}, model: 'test' });
  assert.deepEqual(JSON.parse(prepared.stdin).message.content, [{ type: 'text', text: ' ' }]);
});
