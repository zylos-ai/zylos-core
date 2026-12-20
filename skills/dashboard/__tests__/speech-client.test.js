import fs from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSseParser, createTranscript, decodePcm, joinSpeech, speakableText, speechErrorKey, splitForSynthesis,
  usableCapabilities } from '../public/js/wb/speech-client.js';

// Pure browser helpers behind the Dashboard microphone and read-aloud.

test('dictated pieces join with a space between words and none around CJK text or existing whitespace', () => {
  assert.equal(joinSpeech('Hello', 'world'), 'Hello world');
  assert.equal(joinSpeech('Hello,', 'world'), 'Hello, world');
  assert.equal(joinSpeech('你好', '世界'), '你好世界');
  assert.equal(joinSpeech('Zylos', '支持'), 'Zylos支持');
  assert.equal(joinSpeech('备注：', 'hello'), '备注：hello');
  assert.equal(joinSpeech('好的。', 'Next'), '好的。Next');
  assert.equal(joinSpeech('line\n', 'next'), 'line\nnext');
  assert.equal(joinSpeech('', 'first'), 'first');
  assert.equal(joinSpeech('kept', ''), 'kept');
});

test('a transcript keeps finals in segment order, replaces partials whole and never rewrites a final', () => {
  const transcript = createTranscript('Draft');
  assert.ok(transcript.apply({ type: 'partial', seg: 0, text: 'hel' }));
  assert.deepEqual(transcript.view(), { committed: 'Draft', interim: ' hel', text: 'Draft hel' });
  transcript.apply({ type: 'partial', seg: 0, text: 'hello' });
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

test('ending a dictation drops unfinished partials and keeps the finals', () => {
  const transcript = createTranscript('');
  transcript.apply({ type: 'final', seg: 0, text: '第一句。' });
  transcript.apply({ type: 'partial', seg: 1, text: '没说完' });
  transcript.dropInterim();
  assert.deepEqual(transcript.view(), { committed: '第一句。', interim: '', text: '第一句。' });
});

test('read-aloud text drops code and Markdown markers but keeps the words', () => {
  const markdown = [
    '# Title',
    'Use **bold**, _soft_ and `npm test` with [the docs](https://example.com).',
    '```js',
    'console.log("never spoken");',
    '```',
    '> quoted',
    '- [x] done item',
    '    indented code',
    '| Name | Value |',
    '| --- | --- |',
    '| a | b |',
    '<b>tag</b> ~~gone~~'
  ].join('\n');
  assert.equal(speakableText(markdown),
    'Title\nUse bold, soft and npm test with the docs.\nquoted\ndone item\nName, Value\na, b\ntag gone');
  assert.equal(speakableText('```\nonly code\n```'), '');
});

test('long text splits under the synthesis limit at paragraph, then sentence, then word breaks', () => {
  assert.deepEqual(splitForSynthesis('first paragraph\nsecond one', 20), ['first paragraph', 'second one']);
  assert.deepEqual(splitForSynthesis('One two three. Four five six.', 20), ['One two three.', 'Four five six.']);
  assert.deepEqual(splitForSynthesis('甲乙丙丁戊。己庚辛壬癸。', 8), ['甲乙丙丁戊。', '己庚辛壬癸。']);
  const words = splitForSynthesis('alpha beta gamma delta', 12);
  assert.deepEqual(words, ['alpha beta', 'gamma delta']);
  const unbroken = splitForSynthesis('x'.repeat(25), 10);
  assert.deepEqual(unbroken.map(part => part.length), [10, 10, 5]);
  for (const part of splitForSynthesis('word '.repeat(2000))) assert.ok(part.length <= 4096);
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

test('only capabilities reported available are used, and unknown errors fall back to the generic text', () => {
  assert.deepEqual(usableCapabilities({ stt: { available: true, provider: 'a' }, tts: { available: false } }),
    { stt: { available: true, provider: 'a' }, tts: null });
  assert.deepEqual(usableCapabilities(null), { stt: null, tts: null });
  assert.deepEqual(usableCapabilities({ stt: { available: 'true' } }), { stt: null, tts: null });
  assert.equal(speechErrorKey('quota_exceeded'), 'chat.speech.error.quota_exceeded');
  assert.equal(speechErrorKey('http_500'), 'chat.speech.error.generic');
  assert.equal(speechErrorKey(undefined), 'chat.speech.error.generic');
});

test('every speech key the page uses has English and Chinese text', () => {
  const source = fs.readFileSync(new URL('../public/js/wb/speech-client.js', import.meta.url), 'utf8');
  const codes = [...source.match(/const known = \[([\s\S]*?)\]/)[1].matchAll(/'([a-z_]+)'/g)].map(match => match[1]);
  assert.ok(codes.length >= 10);
  const page = fs.readFileSync(new URL('../public/js/wb/conversation-page.js', import.meta.url), 'utf8');
  const pageKeys = [...page.matchAll(/'(chat\.speech\.[A-Za-z.]+)'/g)].map(match => match[1]);
  assert.ok(pageKeys.length >= 6);
  const keys = [...new Set([...pageKeys, ...codes.map(code => `chat.speech.error.${code}`), 'chat.speech.error.generic'])];
  for (const lang of ['en', 'zh']) {
    const pack = JSON.parse(fs.readFileSync(new URL(`../public/i18n/wb.${lang}.json`, import.meta.url), 'utf8'));
    assert.deepEqual(keys.filter(key => typeof pack[key] !== 'string' || !pack[key]), [], lang);
  }
});
