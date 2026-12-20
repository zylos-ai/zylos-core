import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createComponentFixtures } from '../../../../scripts/generate-component-catalog.js';
import { CONTENT_PREFIX, parseC4Content } from '../c4-content-schema.js';
import { sendExternal } from '../c4-send-external.js';
import { fixture } from './c4-v2-test-helpers.js';

const envelopes = new Map(createComponentFixtures().valid.map(({ key, envelope }) => [key, envelope]));
const encode = envelope => CONTENT_PREFIX + JSON.stringify(envelope);
const ordinary = envelopes.get('markdown@1');

// Exercise the shared send path and C4 storage with a fake sender. Run when
// message projection, capability handling, or outbound media ordering changes.
function setup(t, tier, { senderExitCode = 0 } = {}) {
  const { db, store } = fixture(t);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'channel-content-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const skillsDir = path.join(root, '.claude', 'skills');
  const component = path.join(skillsDir, 'example');
  const mediaTmpRoot = path.join(root, 'allowed');
  fs.mkdirSync(path.join(component, 'scripts'), { recursive: true });
  fs.mkdirSync(mediaTmpRoot);
  fs.writeFileSync(path.join(component, 'scripts', 'send.js'), '');
  if (tier !== undefined) {
    fs.writeFileSync(path.join(component, 'SKILL.md'), `---\nc4_capabilities:\n  content: ${tier}\n---\n`);
  }
  const delivered = [];
  const converted = [];
  let inserts = 0;
  const api = { ...store, getDb: () => db, insertConversation(...args) {
    inserts++;
    return store.insertConversation(...args);
  } };
  const send = message => sendExternal({ channel: 'example', endpoint: 'peer' }, message, {
    api, skillsDir, env: { ZYLOS_DIR: root }, stageMedia: true, mediaTmpRoot,
    readSessionMode: async () => 'multi',
    onConverted: (...args) => converted.push(args),
    spawnSender(_command, args) {
      delivered.push(args.at(-1));
      const child = new EventEmitter();
      queueMicrotask(() => child.emit('close', senderExitCode, null));
      return child;
    },
  });
  return { root, send, delivered, converted, inserts: () => inserts,
    recorded: () => db.prepare('SELECT content FROM conversations ORDER BY id').pluck().all() };
}

test('Markdown projection preserves block order and uses the whole fallback for a question', async t => {
  const f = setup(t, 'markdown');
  const markdown = ordinary.blocks[0];
  const chart = envelopes.get('time_series@1').blocks[0];
  const message = encode({ ...ordinary, blocks: [markdown, chart] });
  const question = envelopes.get('choice@1');
  const questionMessage = encode(question);
  await f.send(message);
  await f.send(questionMessage);
  assert.deepEqual(f.delivered, [markdown.data.text + '\n\n' + chart.fallbackText, question.fallbackText]);
  assert.deepEqual(f.recorded(), [message, questionMessage]);
  assert.deepEqual(f.converted, [['example', 'markdown'], ['example', 'markdown']]);
});

test('a Markdown channel receives the whole fallback for a control envelope', async t => {
  const f = setup(t, 'markdown');
  const control = {
    version: 1,
    kind: 'control',
    messageId: 'stop_question',
    fallbackText: 'The question was closed.',
    interruptId: 'question_interrupt',
    control: { operation: 'stop', messageId: 'original_question' },
  };
  const message = encode(control);
  assert.equal(parseC4Content(message, { submission: true }).kind, 'envelope');
  await f.send(message);
  assert.deepEqual(f.delivered, [control.fallbackText]);
});

test('a failed delivery does not notify the sender of conversion', async t => {
  const f = setup(t, 'markdown', { senderExitCode: 1 });
  await assert.rejects(f.send(encode(ordinary)), { code: 'SEND_FAILED', exitCode: 1 });
  assert.deepEqual(f.delivered, [ordinary.blocks[0].data.text]);
  assert.deepEqual(f.converted, []);
});

test('an envelope-capable channel receives the original envelope', async t => {
  const f = setup(t, 'envelope');
  const message = encode(ordinary);
  await f.send(message);
  assert.deepEqual(f.delivered, [message]);
  assert.deepEqual(f.recorded(), [message]);
  assert.deepEqual(f.converted, []);
});

test('an invalid envelope needs a usable whole-message fallback before storage or delivery', async t => {
  const f = setup(t);
  const fallbackText = 'Human-readable recovery';
  const invalid = { ...ordinary, unexpected: true };
  await assert.rejects(f.send(encode({ ...invalid, fallbackText: undefined })),
    { code: 'STRUCTURED_CONTENT_INVALID' });
  assert.equal(f.inserts(), 0);
  assert.deepEqual(f.delivered, []);
  const recoverable = encode({ ...invalid, fallbackText });
  await f.send(recoverable);
  assert.deepEqual(f.delivered, [fallbackText]);
  assert.deepEqual(f.recorded(), [recoverable]);
});

test('ordinary text bypasses structured content capability validation', async t => {
  const f = setup(t, 'html');
  const messages = ['Hello', '[C4-JSON] inline text'];
  for (const message of messages) await f.send(message);
  assert.deepEqual(f.delivered, messages);
  assert.deepEqual(f.recorded(), messages);
  assert.deepEqual(f.converted, []);
});

test('an invalid content capability rejects a marked envelope before storage or delivery', async t => {
  const f = setup(t, 'html');
  await assert.rejects(f.send(encode(ordinary)), { code: 'CHANNEL_CAPABILITY_INVALID' });
  assert.equal(f.inserts(), 0);
  assert.deepEqual(f.delivered, []);
});

test('projected text passes through the ordinary media source guard', async t => {
  const f = setup(t);
  const file = path.join(f.root, 'outside-allowed-roots.txt');
  fs.writeFileSync(file, 'fixture');
  const fallbackText = `[MEDIA:file]${file}`;
  const error = { code: 'MEDIA_SOURCE_FORBIDDEN' };
  await assert.rejects(f.send(fallbackText), error);
  await assert.rejects(f.send(encode({ ...ordinary, fallbackText })), error);
  assert.equal(f.inserts(), 0);
  assert.deepEqual(f.delivered, []);
  assert.deepEqual(f.converted, []);
});
