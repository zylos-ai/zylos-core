import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

// draft-launch-config.js reaches the runtime catalog through its browser path.
const browserDescriptors = new URL('../public/runtime-descriptors.js', import.meta.url).pathname;
const sourceDescriptors = new URL('../../../cli/lib/runtime/descriptors.js', import.meta.url).href;
registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL && new URL(specifier, context.parentURL).pathname === browserDescriptors) {
      return next(sourceDescriptors, context);
    }
    return next(specifier, context);
  },
});

const { validLaunchConfig, launchConfigFromChanges, draftConfigValue } = await import('../public/js/wb/launch-config.js');
const { launchConfigText } = await import('../public/js/wb/draft-launch-config.js');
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

// T11 (frontend): a new conversation's credential belongs to its engine.
const CRED = 'abcdefghijkl';
test('either launch shape can carry a credential id, and only a non-empty one', () => {
  for (const value of [{ runtime: 'codex', credential: CRED }, { runtime: 'codex', model: 'gpt-5', effort: 'low', credential: CRED },
    { runtime: 'claude', credential: 'builtin' }]) assert.equal(validLaunchConfig(value), true, JSON.stringify(value));
  for (const value of [{ runtime: 'codex', credential: '' }, { runtime: 'codex', credential: null }, { runtime: 'codex', credential: 3 },
    { runtime: 'codex', model: 'gpt-5', credential: CRED }, { credential: CRED }]) {
    assert.equal(validLaunchConfig(value), false, JSON.stringify(value));
  }
});

test('choosing, clearing and carrying a credential through the editor changes', () => {
  const pick = (runtime, credentialId) => ({ kind: 'credential', runtime, credentialId });
  // From the global defaults, choosing only a credential picks its engine with it.
  assert.deepEqual(launchConfigFromChanges(null, [pick('claude', CRED)]), { runtime: 'claude', credential: CRED });
  // Clearing it keeps the rest.
  assert.deepEqual(launchConfigFromChanges({ runtime: 'claude', model: 'opus', effort: 'high', credential: CRED }, [pick('claude', null)]),
    { runtime: 'claude', model: 'opus', effort: 'high' });
  // Another engine drops it; the same engine keeps it; following the defaults clears everything.
  assert.deepEqual(launchConfigFromChanges({ runtime: 'claude', credential: CRED }, [{ kind: 'runtime', value: 'codex' }]), { runtime: 'codex' });
  assert.deepEqual(launchConfigFromChanges({ runtime: 'claude', credential: CRED }, [{ kind: 'runtime', value: 'claude' }]), { runtime: 'claude', credential: CRED });
  assert.equal(launchConfigFromChanges({ runtime: 'claude', credential: CRED }, [{ kind: 'runtime', value: 'inherit' }]), null);
  // A model pair of the same engine keeps it, a reset too; a pair of another engine does not.
  assert.deepEqual(launchConfigFromChanges({ runtime: 'claude', credential: CRED }, [{ kind: 'model', runtime: 'claude', model: 'opus', effort: 'high' }]),
    { runtime: 'claude', model: 'opus', effort: 'high', credential: CRED });
  assert.deepEqual(launchConfigFromChanges({ runtime: 'claude', model: 'opus', effort: 'high', credential: CRED }, [{ kind: 'model', runtime: 'claude', reset: true }]),
    { runtime: 'claude', credential: CRED });
  assert.deepEqual(launchConfigFromChanges({ runtime: 'claude', credential: CRED }, [{ kind: 'model', runtime: 'codex', model: 'gpt-5', effort: 'low' }]),
    { runtime: 'codex', model: 'gpt-5', effort: 'low' });
  // A credential staged before an engine switch to its own engine survives the switch.
  assert.deepEqual(launchConfigFromChanges({ runtime: 'claude' }, [pick('codex', CRED), { kind: 'runtime', value: 'codex' }]),
    { runtime: 'codex', credential: CRED });
  // A credential for another engine replaces the selection with that engine.
  assert.deepEqual(launchConfigFromChanges({ runtime: 'claude', model: 'opus', effort: 'high' }, [pick('codex', CRED)]), { runtime: 'codex', credential: CRED });
});

test('the draft editor value names the chosen credential, or the default when none is chosen', () => {
  const credentials = [
    { id: CRED, runtime: 'claude', name: 'Team', kind: 'api-key', isDefault: true, last4: 'wxyz' },
    { id: 'mnopqrstuvwx', runtime: 'codex', name: 'Other', kind: 'api-key', isDefault: false },
  ];
  assert.deepEqual(draftConfigValue(null, { defaultRuntime: 'claude', credentials }).credential,
    { configured: null, resolved: { id: CRED, source: 'default' }, running: null, options: [{ id: CRED, name: 'Team', kind: 'api-key' }] });
  assert.deepEqual(draftConfigValue({ runtime: 'codex', credential: 'builtin' }, { credentials }).credential.resolved, { id: 'builtin', source: 'builtin' });
  assert.deepEqual(draftConfigValue({ runtime: 'codex' }, { credentials }).credential.resolved, { id: 'builtin', source: 'builtin' });
  assert.equal(draftConfigValue(null, { defaultRuntime: 'claude' }).credential.resolved, null);
  assert.equal(launchConfigText({ runtime: 'claude', credential: CRED }, { credentials }), 'Claude · ' + 'Team');
  assert.equal(launchConfigText({ runtime: 'claude', credential: CRED }, {}), 'Claude · ' + CRED);
  assert.equal(launchConfigText({ runtime: 'claude', credential: 'builtin' }, {}), 'Claude · wb.cred.builtin');
});
