import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fixture } from '../skills/comm-bridge/scripts/__tests__/c4-v2-test-helpers.js';
import { conversationPreview } from '../skills/dashboard/src/lib/chat/history.js';
import { safePreview } from '../skills/dashboard/src/lib/workbench/group-merge.js';
import { createGroupsApi } from '../skills/dashboard/src/lib/workbench/groups-api.js';

const { mentionOnly: capturedMention, literal: capturedLiteral } = JSON.parse(readFileSync(new URL(
  '../skills/comm-bridge/scripts/__tests__/fixtures/openmax-quotes.json', import.meta.url), 'utf8'));

const toChannelMessage = content => content
  .replace(/^\[OPENMAX GROUP:[^\n]+\]/, '[TG GROUP:Example]')
  .replace(/\n<openmax-instruction>[\s\S]*?<\/openmax-instruction>\n/, '');
const mentionOnly = toChannelMessage(capturedMention);
const literal = toChannelMessage(capturedLiteral);

test('External channel chat previews use the requested language and retain literal quote tags', () => {
  const options = { channel: 'telegram', direction: 'in', external: true };
  assert.equal(conversationPreview(mentionOnly, { ...options, locale: 'en' }), '@Agent · 4 quotes');
  assert.equal(conversationPreview(mentionOnly, options), '@Agent · 4 条引用');
  assert.equal(conversationPreview(literal, options), '<quotes count="1">\n</quotes>');
});

test('one C4 snapshot serves both locales in group list and detail previews', async t => {
  const { store } = fixture(t);
  store.insertConversation('in', 'telegram', 'example', mentionOnly, { groupName: 'example' });
  const [group] = store.queries.listGroups({ localizedPreviews: true });
  const snapshot = { readAt: Date.now(), listKnown: true, rows: [{
    sessionGroup: group.sessionGroup, presence: 'running', live: { status: { valid: true, state: 'idle' } },
    preview: safePreview(group),
  }] };
  const api = createGroupsApi({ workbench: { getSnapshot: async () => snapshot } });
  for (const [locale, expected] of [['en', '@Agent · 4 quotes'], ['zh', '@Agent · 4 条引用']]) {
    const list = await api.list(new URLSearchParams(), { locale });
    const detail = await api.detail(group.sessionGroup, new URLSearchParams(), { locale });
    assert.equal(list.items[0].currentAction.message, expected);
    assert.equal(detail.currentAction.message, expected);
    assert.equal(detail.preview.text, expected);
    assert.equal(Object.hasOwn(detail.preview, 'messageEn'), false);
  }
});
