import test from 'node:test';
import assert from 'node:assert/strict';
import { createSseParser, createTranscript, decodePcm, splitForSynthesis, usableCapabilities } from '../public/js/wb/speech-client.js';

// Pure browser helpers behind the Dashboard microphone and read-aloud.

test('a transcript keeps finals in segment order, replaces a partial segment whole and never rewrites a final', () => {
  const transcript = createTranscript('Draft');
  assert.ok(transcript.apply({ type: 'partial', seg: 0, text: 'hel' }));
  assert.deepEqual(transcript.view(), { committed: 'Draft', interim: ' hel', text: 'Draft hel' });
  transcript.apply({ type: 'partial', seg: 0, text: 'hello' });
  assert.equal(transcript.view().interim, ' hello');
  transcript.apply({ type: 'final', seg: 0, text: 'hello there' });
  assert.equal(transcript.apply({ type: 'partial', seg: 0, text: 'rewritten' }), false);
  assert.equal(transcript.apply({ type: 'final', seg: 0, text: 'rewritten' }), false);
  // A later segment finishing first stays interim until every earlier segment is final.
  transcript.apply({ type: 'partial', seg: 1, text: 'how' });
  transcript.apply({ type: 'final', seg: 2, text: 'today' });
  assert.deepEqual(transcript.view(), { committed: 'Draft hello there', interim: ' how today', text: 'Draft hello there how today' });
  transcript.apply({ type: 'final', seg: 1, text: 'how are you' });
  assert.equal(transcript.view().committed, 'Draft hello there how are you today');
  assert.equal(transcript.view().interim, '');
  assert.equal(transcript.apply({ type: 'final', seg: '3', text: 'x' }), false);
  assert.equal(transcript.apply({ type: 'warning', seg: 3, text: 'x' }), false);
});

test('long text splits into pieces under the synthesis limit without losing text, and whitespace-only text into none', () => {
  const unbroken = splitForSynthesis('x'.repeat(25), 10);
  assert.deepEqual(unbroken.map(part => part.length), [10, 10, 5]);
  // Distinct words, so a dropped or repeated piece changes the joined text.
  const original = Array.from({ length: 1500 }, (_, i) => `w${i}`).join(' ');
  assert.ok(original.length > 4096);
  const parts = splitForSynthesis(original);
  assert.ok(parts.length > 1);
  for (const part of parts) assert.ok(part.length <= 4096);
  assert.equal(parts.join(' '), original);
  assert.deepEqual(splitForSynthesis('   '), []);
});

test('the SSE parser joins records split across chunks and reports a bad payload as an error', () => {
  const push = createSseParser();
  assert.deepEqual(push('event: start\ndata: {"format":'), []);
  assert.deepEqual(push('{"rate":24000}}\n\n: keep-alive\n\nevent: audio\r\ndata: {"data":"AAA="}\r\n\r\n'), [
    { event: 'start', data: { format: { rate: 24000 } } },
    { event: 'audio', data: { data: 'AAA=' } }
  ]);
  assert.deepEqual(push('data: {"a":\ndata: 1}\n\n'), [{ event: 'message', data: { a: 1 } }]);
  assert.deepEqual(push('event: done\ndata: not json\n\n'), [{ event: 'error', data: { code: 'invalid_response', recoverable: false } }]);
});

test('PCM decoding reads signed little-endian samples per channel and ignores a trailing partial frame', () => {
  const bytes = Buffer.from([0x00, 0x80, 0xff, 0x7f, 0x00, 0x00, 0x00, 0x40, 0x01]);
  const atob = value => Buffer.from(value, 'base64').toString('latin1');
  const [left, right] = decodePcm(bytes.toString('base64'), 2, atob);
  assert.deepEqual([...left], [-1, 0]);
  assert.deepEqual([...right], [32767 / 32768, 0.5]);
  const [mono] = decodePcm(bytes.toString('base64'), 1, atob);
  assert.equal(mono.length, 4);
});

test('only capabilities that Core reports as available are used', () => {
  assert.deepEqual(usableCapabilities({ stt: { available: true, provider: 'a' }, tts: { available: false } }),
    { stt: { available: true, provider: 'a' }, tts: null });
  assert.deepEqual(usableCapabilities(null), { stt: null, tts: null });
  assert.deepEqual(usableCapabilities({ stt: { available: 'true' } }), { stt: null, tts: null });
});
