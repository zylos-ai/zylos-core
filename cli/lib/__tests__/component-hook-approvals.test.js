import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { sandboxCommand } from '../../commands/sandbox.js';
import { readComponentHook } from '../component-hook-declarations.js';
import { approveComponentHook, authorizeComponentHook, describeComponentHook, removeComponentHookApprovals } from '../component-hook-approvals.js';
import { previewComponentProfile } from '../sandbox/profile.js';
import { runComponentSandbox } from '../sandbox/runner.js';
import { buildChain, legacyComponentHook, loadComponentShardDeclarations, removeLegacyComponentShards } from '../../../skills/activity-monitor/scripts/shard-registry.js';
import { emitComponentHook } from '../../../skills/activity-monitor/scripts/component-session-start.js';
import { runApprovedScript, runBeforeSendHook } from '../../../skills/comm-bridge/scripts/c4-channel-hooks.js';
import { runHookProcess } from '../../../skills/comm-bridge/scripts/c4-hook-process.js';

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

function setProfile(f, enabled) {
  const { profile } = previewComponentProfile(f.root, 'example', f.component);
  const directory = path.join(f.root, 'sandbox/profiles/components');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, 'example.json');
  fs.writeFileSync(file, JSON.stringify({ ...profile, enabled }), { mode: 0o600 });
  return file;
}

async function approveFromCli(t, f, event, digest, ...scope) {
  const exitCode = process.exitCode;
  process.exitCode = undefined;
  const log = t.mock.method(console, 'log', () => {});
  const error = t.mock.method(console, 'error', () => {});
  try {
    await sandboxCommand(['hooks', 'approve', 'example', event, digest, ...scope], { root: f.root });
    return log.mock.calls.length
      ? JSON.parse(log.mock.calls[0].arguments[0])
      : process.exitCode;
  } finally {
    error.mock.restore();
    log.mock.restore();
    process.exitCode = exitCode;
  }
}

function legacyDeclaration(f) {
  const directory = path.join(f.root, '.zylos/shards.d');
  fs.mkdirSync(directory);
  const shard = { name: 'legacy', order: 10, emitter: 'skills/example/legacy.mjs' };
  fs.writeFileSync(path.join(directory, 'legacy.json'), JSON.stringify(shard));
  fs.writeFileSync(path.join(f.component, 'legacy.mjs'), 'export const emit = context => context.session_group;');
  const { declarations } = loadComponentShardDeclarations({ zylosDir: f.root });
  return legacyComponentHook(declarations[0], f.root);
}

test('explicit startup all approval covers Origin and new sessions for declared and legacy hooks', async t => {
  const f = fixture(t, { session_start: { hook_id: 'rules', text: 'Context' } });
  const declared = f.read('session_start');
  const legacy = legacyDeclaration(f);
  for (const [declaration, event] of [[declared, 'session_start'], [legacy, 'session_start:legacy']]) {
    const { digest } = describeComponentHook(declaration);
    const approval = await approveFromCli(t, f, event, digest, 'all');
    assert.equal(approval.scope, 'all');
    for (const group of ['origin', 'telegram:future-room']) {
      assert.equal(authorizeComponentHook(f.root, declaration, group).digest, digest);
    }
  }
});

test('global approval cannot be mixed with an exact session group', async t => {
  const f = fixture(t, { session_start: { hook_id: 'rules', text: 'Context' } });
  const declaration = f.read('session_start');
  const { digest } = describeComponentHook(declaration);
  assert.equal(await approveFromCli(t, f, 'session_start', digest, 'all', 'origin'), 1);
  assert.equal(authorizeComponentHook(f.root, declaration, 'origin'), null);
});

test('BeforeSend rejects global scope at approval and when reading a stored approval', async t => {
  const f = fixture(t, { before_send: { hook_id: 'check', entry: 'hook.mjs', timeout_ms: 1000 } });
  const declaration = f.read('before_send');
  const { digest } = describeComponentHook(declaration);
  assert.equal(await approveFromCli(t, f, 'before_send', digest, 'all'), 1);
  f.approve('before_send');
  const file = path.join(f.root, 'sandbox/hook-approvals/example.before_send.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1, digest, scope: 'all' }));
  assert.throws(() => authorizeComponentHook(f.root, declaration, 'example:room'), { code: 'HOOK_APPROVAL_REQUIRED' });
  assert.equal(authorizeComponentHook(f.root, declaration, 'origin'), null);
});

test('approved script hooks share host execution when sandboxing is off', async t => {
  const hook = { hook_id: 'check', entry: 'hook.mjs', timeout_ms: 1000 };
  const f = fixture(t, { session_start: hook, before_send: hook });
  const legacy = legacyDeclaration(f);
  fs.writeFileSync(path.join(f.component, 'hook.mjs'), [
    "import fs from 'node:fs';",
    'const { request, context } = JSON.parse(fs.readFileSync(0, "utf8"));',
    'if (process.cwd() !== fs.realpathSync(process.env.ZYLOS_DIR + "/.claude/skills/example")) throw new Error("cwd");',
    'process.stdout.write(JSON.stringify(request ? { version: 1, decision: "continue" }',
    '  : { version: 1, text: context.session_group }));',
  ].join('\n'));
  f.approve('session_start');
  f.approve('before_send');
  approveComponentHook(f.root, legacy, describeComponentHook(legacy).digest);
  const group = 'example:room';
  const env = { ZYLOS_DIR: f.root, ZYLOS_SESSION_GROUP: group };
  const run = options => {
    assert.deepEqual(Object.keys(options.env).sort(), ['HOME', 'PATH', 'ZYLOS_DIR']);
    assert.equal(options.env.ZYLOS_DIR, f.root);
    return runHookProcess(options);
  };
  for (const hasProfile of [false, true]) {
    if (hasProfile) setProfile(f, false);
    assert.equal(await emitComponentHook(f.root, f.read('session_start'), {}, { env, run }), group);
    assert.equal(await emitComponentHook(f.root, legacy, {}, { env, run }), group);
    const result = await runBeforeSendHook({ channel: 'example', endpoint: null }, 'message',
      { group, env, skillsDir: f.skillsDir, run });
    assert.equal(result.decision, 'continue');
  }
});

test('the host child rechecks its source tree before importing the hook', async t => {
  const f = fixture(t, { session_start: { hook_id: 'rules', entry: 'hook.mjs', timeout_ms: 1000 } });
  const declaration = f.read('session_start');
  f.approve('session_start');
  const env = { ZYLOS_SESSION_GROUP: 'example:room' };
  await assert.rejects(emitComponentHook(f.root, declaration, {}, {
    env,
    run(options) {
      fs.writeFileSync(path.join(f.component, 'hook.mjs'), 'process.stdout.write(\'{"version":1,"text":"Changed"}\');');
      return runHookProcess(options);
    },
  }), { code: 'HOOK_EXEC_FAILED' });
});

test('approved host scripts obey the shared deadline', async t => {
  const f = fixture(t, { session_start: { hook_id: 'rules', entry: 'hook.mjs', timeout_ms: 250 } });
  fs.writeFileSync(path.join(f.component, 'hook.mjs'), 'setInterval(() => {}, 1000);');
  f.approve('session_start');
  const env = { ZYLOS_SESSION_GROUP: 'example:room' };
  await assert.rejects(emitComponentHook(f.root, f.read('session_start'), {}, { env }), { code: 'HOOK_TIMEOUT' });
});

test('approved host scripts obey the shared stdout limit', async t => {
  const f = fixture(t, { session_start: { hook_id: 'rules', entry: 'hook.mjs', timeout_ms: 1000 } });
  fs.writeFileSync(path.join(f.component, 'hook.mjs'), 'process.stdout.write("x".repeat(1024 * 1024 + 1));');
  f.approve('session_start');
  const env = { ZYLOS_SESSION_GROUP: 'example:room' };
  await assert.rejects(emitComponentHook(f.root, f.read('session_start'), {}, { env }), { code: 'HOOK_INVALID_OUTPUT' });
});

test('a malformed sandbox profile refuses execution', async t => {
  const f = fixture(t, { session_start: { hook_id: 'rules', entry: 'hook.mjs', timeout_ms: 1000 } });
  f.approve('session_start');
  fs.writeFileSync(setProfile(f, false), '{');
  const env = { ZYLOS_SESSION_GROUP: 'example:room' };
  const run = t.mock.fn();
  await assert.rejects(emitComponentHook(f.root, f.read('session_start'), {}, { env, run }), { code: 'INVALID_SANDBOX_PROFILE' });
  assert.equal(run.mock.callCount(), 0);
});

test('an enabled profile selects the sandbox runner and refuses when sandbox support is unavailable', async t => {
  const f = fixture(t, { session_start: { hook_id: 'rules', entry: 'hook.mjs', timeout_ms: 1000 } });
  f.approve('session_start');
  setProfile(f, true);
  const approval = authorizeComponentHook(f.root, f.read('session_start'), 'example:room');
  await assert.rejects(runApprovedScript(f.root, approval, {}, {
    async run({ args, cwd }) {
      assert.equal(cwd, undefined);
      assert.equal(path.basename(args[0]), 'runner.js');
      await assert.rejects(runComponentSandbox(JSON.parse(args[1]), {
        probe: () => ({ ok: false, code: 'BWRAP_NOT_FOUND' }),
      }), { code: 'BWRAP_NOT_FOUND' });
      return { exitCode: 1 };
    },
  }), { code: 'HOOK_EXEC_FAILED' });
});
