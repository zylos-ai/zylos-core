import assert from 'node:assert/strict';
import { test } from 'node:test';

const { validLaunchConfig, launchConfigFromChanges } = await import('../public/js/wb/launch-config.js');
const { validComposeDraft } = await import('../public/js/wb/chat-drafts.js');

const custom = { id: 'claude-custom', selections: ['opus', '1m'] };

test('a launch configuration is the global defaults, an engine alone, or an engine with a complete model pair', () => {
  for (const value of [null, { runtime: 'codex' }, { runtime: 'codex', model: 'gpt-5', effort: 'low' },
    { runtime: 'claude', model: custom, effort: 'high' }]) assert.equal(validLaunchConfig(value), true, JSON.stringify(value));
  for (const value of [undefined, {}, { runtime: ' ' }, { runtime: 'codex', model: 'gpt-5' },
    { runtime: 'codex', model: 'gpt-5', effort: '' }, { runtime: 'codex', effort: 'low', extra: 1 },
    { runtime: 'codex', model: 'gpt-5', effort: 'low', extra: 1 },
    { runtime: 'claude', model: { id: 'x', selections: [1] }, effort: 'high' }]) {
    assert.equal(validLaunchConfig(value), false, JSON.stringify(value));
  }
});

test('editor changes become the selection: follow-global clears it, an engine alone drops the pair, a pair carries its engine', () => {
  const pair = { runtime: 'codex', model: 'gpt-5', effort: 'low' };
  assert.equal(launchConfigFromChanges(pair, [{ kind: 'runtime', value: 'inherit' }]), null);
  assert.deepEqual(launchConfigFromChanges(pair, [{ kind: 'runtime', value: 'claude' }]), { runtime: 'claude' });
  assert.equal(launchConfigFromChanges(pair, [{ kind: 'runtime', value: 'codex' }]), pair);
  assert.deepEqual(launchConfigFromChanges(null, [{ kind: 'runtime', value: 'codex' }, { kind: 'model', ...pair }]), pair);
  assert.deepEqual(launchConfigFromChanges(pair, [{ kind: 'model', runtime: 'codex', reset: true }]), { runtime: 'codex' });
});

test('a stored first send keeps only a valid configuration', () => {
  const draft = pending => ({ text: 'hi', quote: null, annotations: [], seq: 0, pending });
  const base = { content: 'hi', quote: null, answered: true };
  assert.equal(validComposeDraft(draft(base)), true, 'a send stored before this field existed');
  assert.equal(validComposeDraft(draft({ ...base, launchConfig: null })), true);
  assert.equal(validComposeDraft(draft({ ...base, launchConfig: { runtime: 'codex' } })), true);
  assert.equal(validComposeDraft(draft({ ...base, launchConfig: { runtime: 'codex', model: 'gpt-5' } })), false);
});

// A new conversation's credential belongs to its engine.
const CRED = 'abcdefghijkl';
test('either launch shape can carry a credential id, and only a non-empty one', () => {
  for (const value of [{ runtime: 'codex', credential: CRED }, { runtime: 'codex', model: 'gpt-5', effort: 'low', credential: CRED },
    { runtime: 'claude', credential: 'builtin' }]) assert.equal(validLaunchConfig(value), true, JSON.stringify(value));
  for (const value of [{ runtime: 'codex', credential: '' }, { runtime: 'codex', credential: null }, { runtime: 'codex', credential: 3 },
    { runtime: 'codex', model: 'gpt-5', credential: CRED }, { credential: CRED }]) {
    assert.equal(validLaunchConfig(value), false, JSON.stringify(value));
  }
});
