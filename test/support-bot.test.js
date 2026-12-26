import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  loadKnowledgeBase,
  matchEntries,
  findEntry,
} from '../skills/support-bot/scripts/support.js';

const SCRIPT = fileURLToPath(new URL('../skills/support-bot/scripts/support.js', import.meta.url));

function runCli(...args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
}

test('knowledge base has unique ids and a valid fallback', () => {
  const knowledgeBase = loadKnowledgeBase();
  const ids = knowledgeBase.entries.map((entry) => entry.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(findEntry(knowledgeBase, knowledgeBase.fallback));
  for (const entry of knowledgeBase.entries) {
    assert.equal(typeof entry.title, 'string');
    assert.ok(Array.isArray(entry.steps) && entry.steps.length > 0, `${entry.id} needs steps`);
    assert.ok(Array.isArray(entry.commands), `${entry.id} needs a commands array`);
  }
});

test('matching routes dashboard login symptoms to the dashboard guide', () => {
  const knowledgeBase = loadKnowledgeBase();
  const matches = matchEntries(knowledgeBase, 'dashboard login password not working');
  assert.equal(matches[0].entry.id, 'dashboard-access');
  assert.ok(matches[0].score > 0);
});

test('matching routes channel delivery symptoms to the messaging guide', () => {
  const knowledgeBase = loadKnowledgeBase();
  const matches = matchEntries(knowledgeBase, 'telegram messages not arriving and no reply');
  assert.equal(matches[0].entry.id, 'messaging-delivery');
});

test('unmatched text falls back to general triage', () => {
  const knowledgeBase = loadKnowledgeBase();
  const matches = matchEntries(knowledgeBase, 'purple elephant dancing');
  assert.equal(matches.length, 1);
  assert.equal(matches[0].entry.id, 'general-triage');
  assert.equal(matches[0].fallback, true);
});

test('list emits parseable JSON', () => {
  const result = runCli('list', '--json');
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ok, true);
  assert.ok(payload.entries.some((entry) => entry.id === 'services-down'));
});

test('match returns a ranked guide with steps', () => {
  const result = runCli('match', 'self upgrade stuck', '--json');
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ok, true);
  assert.equal(payload.matches[0].entry.id, 'upgrade-recovery');
  assert.ok(payload.matches[0].entry.steps.length > 0);
});

test('show prints a guide and rejects unknown ids', () => {
  const shown = runCli('show', 'runtime-auth');
  assert.equal(shown.status, 0, shown.stderr);
  assert.match(shown.stdout, /runtime/i);

  const missing = runCli('show', 'does-not-exist');
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /unknown guide id/i);
});
