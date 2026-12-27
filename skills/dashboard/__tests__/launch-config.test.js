import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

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

test('the editor reads a selection as a saved configuration of the same shape', () => {
  assert.deepEqual(draftConfigValue(null, { defaultRuntime: 'claude' }), {
    runtime: { ok: true, data: { desired: { mode: 'inherit' }, resolved: { runtime: 'claude' } } },
    model: { ok: true, data: { runtime: 'claude', desired: { runtime: 'claude', mode: 'default' } } },
    modelOverrides: [],
  });
  const pair = draftConfigValue({ runtime: 'codex', model: 'gpt-5', effort: 'low' }, { defaultRuntime: 'claude' });
  assert.deepEqual(pair.runtime.data.desired, { mode: 'override', runtime: 'codex' });
  assert.deepEqual(pair.modelOverrides, [{ runtime: 'codex', mode: 'override', model: 'gpt-5', effort: 'low' }]);
  const chosen = draftConfigValue({ runtime: 'claude', model: custom, effort: 'high' }, { defaultRuntime: 'claude' });
  assert.deepEqual(chosen.model.data.desired.custom, custom);
  assert.notEqual(chosen.model.data.desired.custom.selections, custom.selections, 'the editor cannot change the selection in place');
});

test('the summary names the global defaults until something is chosen, and leaves out what is not read yet', () => {
  const t = (key, vars) => vars ? key + ' ' + JSON.stringify(vars) : key;
  const meta = { codex: { current_model: 'gpt-5', current_effort: 'medium', models: [{ id: 'gpt-5', display_name: 'GPT-5' }] } };
  assert.equal(launchConfigText(null, { defaultRuntime: 'codex', meta }, t),
    'chat.launch.followGlobal {"config":"Codex · GPT-5 · wb.term.effort medium"}');
  assert.equal(launchConfigText({ runtime: 'codex' }, { defaultRuntime: 'claude', meta }, t), 'Codex · GPT-5 · wb.term.effort medium');
  assert.equal(launchConfigText({ runtime: 'codex', model: 'gpt-5', effort: 'low' }, { meta }, t), 'Codex · GPT-5 · wb.term.effort low');
  assert.equal(launchConfigText({ runtime: 'claude' }, { defaultRuntime: 'codex', meta }, t), 'Claude');
  assert.equal(launchConfigText(null, {}, t), 'chat.launch.loading');
});

test('a stored first send keeps only a valid configuration', () => {
  const draft = pending => ({ text: 'hi', quote: null, annotations: [], seq: 0, pending });
  const base = { content: 'hi', quote: null, answered: true };
  assert.equal(validComposeDraft(draft(base)), true, 'a send stored before this field existed');
  assert.equal(validComposeDraft(draft({ ...base, launchConfig: null })), true);
  assert.equal(validComposeDraft(draft({ ...base, launchConfig: { runtime: 'codex' } })), true);
  assert.equal(validComposeDraft(draft({ ...base, launchConfig: { runtime: 'codex', model: 'gpt-5' } })), false);
});
