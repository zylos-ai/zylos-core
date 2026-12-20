import test from 'node:test';
import assert from 'node:assert/strict';
import { CONTENT_PREFIX, parseC4Content, findC4ContentError, REGISTERED_COMPONENT_KEYS, MODEL_INSTRUCTIONS } from '../c4-content-schema.js';

const encode = envelope => CONTENT_PREFIX + JSON.stringify(envelope);
const message = (type, data) => ({
  version: 1, kind: 'message', messageId: 'test', fallbackText: 'Summary',
  blocks: [{ id: 'block', type, schemaVersion: 1, data, fallbackText: 'Summary' }],
});
const metric = extra => message('metric', { label: 'Latency', value: 240, ...extra });
const hunk = rows => ({ oldStart: 1, newStart: 1, rows });
const row = { op: 'context', text: '' };
const diff = hunks => message('diff', { path: 'src/config.js', hunks });
const accepts = envelope => {
  assert.equal(parseC4Content(encode(envelope), { submission: true }).kind, 'envelope');
  assert.equal(findC4ContentError(encode(envelope)), null);
};
function rejects(envelope, code, path, historical = false) {
  const content = encode(envelope);
  assert.equal(parseC4Content(content, { submission: true }).kind, 'invalid');
  const failure = findC4ContentError(content);
  assert.equal(failure.code, code);
  assert.equal(failure.path, '/blocks/0/data' + path);
  assert.equal(parseC4Content(content).kind, historical ? 'envelope' : 'invalid');
}

test('metric previous accepts the current value types and temporal fields', () => {
  for (const value of [320, 'x'.repeat(64), null]) {
    accepts(metric({ previous: { value, label: 'Previous', asOf: '2026-12-20' } }));
  }
});
test('metric previous is closed', () => {
  rejects(metric({ previous: { value: 320, unit: 'ms' } }), 'additionalProperties', '/previous');
});
test('metric direction and delta sign agree', () => {
  for (const [direction, value] of [['up', 1], ['down', -1], ['flat', 0]]) accepts(metric({ delta: { direction, value } }));
  for (const [direction, value] of [['up', 0], ['up', -1], ['down', 0], ['down', 1], ['flat', 1], ['flat', -1]]) {
    rejects(metric({ delta: { direction, value } }), 'metricDirectionSign', '/delta/value', true);
  }
});
test('metric delta without direction permits any sign', () => {
  for (const value of [-1, 0, 1]) accepts(metric({ delta: { value } }));
});
test('diff accepts the four closed row forms and literal HTML', () => {
  const envelope = diff([hunk([row, { op: 'add', new: '<script>alert(1)</script>' }, { op: 'delete', old: 'old' }, { op: 'replace', old: 'a', new: 'b' }])]);
  accepts(envelope);
  assert.deepEqual(parseC4Content(encode(envelope)).envelope, envelope);
});
test('diff rejects unknown row operation', () => {
  rejects(diff([hunk([{ op: 'move', text: 'a' }])]), 'enum', '/hunks/0/rows/0/op');
});
test('diff replacement requires new text', () => {
  rejects(diff([hunk([{ op: 'replace', old: 'a' }])]), 'required', '/hunks/0/rows/0/new');
});
test('diff rejects CR and LF inside a row', () => {
  for (const text of ['a\nb', 'a\rb', 'a\n', 'a\r']) {
    rejects(diff([hunk([{ op: 'context', text }])]), 'not', '/hunks/0/rows/0/text');
  }
});
test('diff data and rows reject extra fields', () => {
  const envelope = diff([hunk([row])]);
  envelope.blocks[0].data.action = { type: 'patch.apply' };
  rejects(envelope, 'additionalProperties', '');
  rejects(diff([hunk([{ op: 'add', new: 'x', url: 'https://example.com' }])]),
    'additionalProperties', '/hunks/0/rows/0');
});
test('diff permits at most 50 hunks', () => {
  accepts(diff(Array.from({ length: 50 }, () => hunk([row]))));
  rejects(diff(Array.from({ length: 51 }, () => hunk([row]))), 'maxItems', '/hunks');
});
test('diff permits at most 500 aggregate rows on submission', () => {
  accepts(diff([hunk(Array(250).fill(row)), hunk(Array(250).fill(row))]));
  rejects(diff([hunk(Array(250).fill(row)), hunk(Array(251).fill(row))]), 'diffRowLimit', '/hunks', true);
});
test('metric and diff are omitted from implemented component guidance', () => {
  for (const key of ['metric@1', 'diff@1']) {
    assert.equal(REGISTERED_COMPONENT_KEYS.includes(key), false);
    assert.equal(MODEL_INSTRUCTIONS.includes(key), false);
  }
});
