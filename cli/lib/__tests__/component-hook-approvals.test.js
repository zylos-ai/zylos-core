import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { readComponentHook } from '../component-hook-declarations.js';
import { approveComponentHook, authorizeComponentHook, describeComponentHook, removeComponentHookApprovals } from '../component-hook-approvals.js';
import { buildChain, removeLegacyComponentShards } from '../../../skills/activity-monitor/scripts/shard-registry.js';
import { emitComponentHook } from '../../../skills/activity-monitor/scripts/component-session-start.js';
import { runBeforeSendHook } from '../../../skills/comm-bridge/scripts/c4-channel-hooks.js';

function fixture(t, hooks) {
  const root = fs.mkdtempSync(path.join(process.env.ZYLOS_DIR, 'hooks-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const skillsDir = path.join(root, '.claude/skills');
  const component = path.join(skillsDir, 'example');
  fs.mkdirSync(component, { recursive: true });
  fs.mkdirSync(path.join(root, '.zylos'));
  fs.writeFileSync(path.join(root, '.zylos/components.json'), '{"example":{}}');
  const manifest = c4 => fs.writeFileSync(path.join(component, 'SKILL.md'), `---\nc4: ${JSON.stringify(c4)}\n---\n`);
  manifest(hooks);
  fs.writeFileSync(path.join(component, 'hook.mjs'), '');
  const read = event => readComponentHook('example', event, skillsDir);
  function approve(event, scope) {
    const declaration = read(event);
    return approveComponentHook(root, declaration, describeComponentHook(declaration).digest, scope);
  }
  return { root, skillsDir, component, manifest, read, approve };
}

test('the startup shard emits only currently approved static content in its authorized sessions', async t => {
  const originalGroup = process.env.ZYLOS_SESSION_GROUP;
  t.after(() => {
    if (originalGroup === undefined) delete process.env.ZYLOS_SESSION_GROUP;
    else process.env.ZYLOS_SESSION_GROUP = originalGroup;
  });
  const hook = { hook_id: 'rules', text: 'Approved context' };
  const f = fixture(t, { session_start: hook });
  const shard = buildChain({ zylosDir: f.root }).chain.find(item => item.name === 'component-hooks');
  process.env.ZYLOS_SESSION_GROUP = 'example:room';
  assert.equal(await shard.emit({}), '');
  f.approve('session_start');
  fs.writeFileSync(path.join(f.component, 'other.mjs'), 'unrelated package update');
  assert.equal(await shard.emit({}), hook.text);
  process.env.ZYLOS_SESSION_GROUP = 'example-other:room';
  assert.equal(await shard.emit({}), '');
  f.approve('session_start', ['origin']);
  process.env.ZYLOS_SESSION_GROUP = 'origin';
  assert.equal(await shard.emit({}), hook.text);
  f.manifest({ session_start: { ...hook, text: 'Unapproved context' } });
  assert.equal(await shard.emit({}), '');
});

test('before-send scripts require a matching source tree approval within scope', async t => {
  const f = fixture(t, { before_send: { hook_id: 'check', entry: 'hook.mjs', timeout_ms: 300 } });
  const request = { channel: 'example', endpoint: 'recipient' };
  const env = { ZYLOS_DIR: f.root };
  let runs = 0;
  const run = async () => {
    runs++;
    return { exitCode: 0, stdout: '{"version":1,"decision":"continue"}' };
  };
  const invoke = group => runBeforeSendHook(request, 'message', { skillsDir: f.skillsDir, env, group, run });
  await assert.rejects(invoke('example:recipient'), { code: 'HOOK_APPROVAL_REQUIRED' });
  f.approve('before_send');
  assert.equal(await invoke('origin'), null);
  const dependencies = path.join(f.component, 'node_modules');
  fs.mkdirSync(dependencies);
  fs.writeFileSync(path.join(dependencies, 'dependency.mjs'), '');
  assert.equal((await invoke('example:recipient')).decision, 'continue');
  fs.writeFileSync(path.join(f.component, 'other.mjs'), 'package update');
  await assert.rejects(invoke('example:recipient'), { code: 'HOOK_APPROVAL_REQUIRED' });
  assert.equal(runs, 1);
});

test('only a versioned text result crosses the session-start subprocess boundary', async t => {
  const f = fixture(t, { session_start: { hook_id: 'rules', entry: 'hook.mjs', timeout_ms: 300 } });
  const declaration = f.read('session_start');
  f.approve('session_start');
  const env = { ZYLOS_SESSION_GROUP: 'example:room', PRIVATE: 'secret' };
  const payload = { session_id: 'session', source: 'startup', private: 'secret' };
  const invoke = stdout => emitComponentHook(f.root, declaration, payload, { env, run: async options => {
    assert.deepEqual(options.env, { ZYLOS_DIR: f.root });
    const { context, hook_event_name: event } = JSON.parse(options.input);
    assert.equal(event, 'SessionStart');
    assert.deepEqual(context, { component: 'example', session_group: 'example:room', session_id: 'session', source: 'startup' });
    return { exitCode: 0, stdout };
  } });
  assert.equal(await invoke('{"version":1,"text":"Context"}'), 'Context');
  await assert.rejects(invoke('{"version":1,"text":"Context","env":{}}'), { code: 'HOOK_INVALID_OUTPUT' });
});

test('removing a component clears its current and legacy hook registrations', t => {
  const f = fixture(t, {
    session_start: { hook_id: 'rules', text: 'Context' },
    before_send: { hook_id: 'check', entry: 'hook.mjs', timeout_ms: 300 },
  });
  const dir = path.join(f.root, '.zylos/shards.d');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'legacy.json'), JSON.stringify({
    name: 'legacy', order: 10, emitter: 'skills/example/hook.mjs',
  }));
  f.approve('session_start');
  f.approve('before_send');
  removeComponentHookApprovals(f.root, 'example');
  removeLegacyComponentShards(f.root, 'example');
  assert.equal(authorizeComponentHook(f.root, f.read('session_start'), 'example:room'), null);
  assert.throws(() => authorizeComponentHook(f.root, f.read('before_send'), 'example:room'), { code: 'HOOK_APPROVAL_REQUIRED' });
  assert.equal(buildChain({ zylosDir: f.root }).chain.some(shard => shard.name === 'legacy'), false);
});
