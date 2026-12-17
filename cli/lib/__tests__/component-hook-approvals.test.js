import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { sandboxCommand } from '../../commands/sandbox.js';
import { readComponentHook } from '../component-hook-declarations.js';
import {
  approveComponentHook, authorizeComponentHook, describeComponentHook, removeComponentHookApprovals,
  renewComponentHookApprovals, snapshotComponentHookApprovals,
} from '../component-hook-approvals.js';
import { previewComponentProfile } from '../sandbox/profile.js';
import { runComponentSandbox } from '../sandbox/runner.js';
import { buildChain, componentShardHook, legacyComponentHook, loadComponentShardDeclarations, removeLegacyComponentShards } from '../../../skills/activity-monitor/scripts/shard-registry.js';
import { emitComponentHook } from '../../../skills/activity-monitor/scripts/component-session-start.js';
import { runSessionStartShard } from '../../../skills/activity-monitor/scripts/session-start-orchestrator.js';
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
  setProfile(f, true);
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

test('before-send scripts require a matching declaration approval within scope', async t => {
  const f = fixture(t, { before_send: { hook_id: 'check', entry: 'hook.mjs', timeout_ms: 300 } });
  setProfile(f, true);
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
  fs.symlinkSync('hook.mjs', path.join(f.component, 'unrelated-link'));
  assert.equal((await invoke('example:recipient')).decision, 'continue');
  f.manifest({ before_send: { hook_id: 'changed', entry: 'hook.mjs', timeout_ms: 300 } });
  await assert.rejects(invoke('example:recipient'), { code: 'HOOK_APPROVAL_REQUIRED' });
  assert.equal(runs, 2);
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
  setProfile(f, true);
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
      assert.deepEqual(authorizeComponentHook(f.root, declaration, group), declaration);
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
  setProfile(f, true);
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

test('host hook authorization and child launch skip the source tree scan', async t => {
  const f = fixture(t, { session_start: { hook_id: 'rules', entry: 'hook.mjs', timeout_ms: 1000 } });
  fs.writeFileSync(path.join(f.component, 'hook.mjs'), 'process.stdout.write(JSON.stringify({ version: 1, text: "Context" }));');
  // The full-tree walker rejects symlinks, even away from the entry path.
  fs.symlinkSync('hook.mjs', path.join(f.component, 'unrelated-link'));
  const env = { ZYLOS_SESSION_GROUP: 'example:room' };
  assert.equal(await emitComponentHook(f.root, f.read('session_start'), {}, { env }), 'Context');
});

test('startup caps the subprocess by the remaining deadline and skips an exhausted budget', async t => {
  const f = fixture(t, { session_start: { hook_id: 'rules', entry: 'hook.mjs', timeout_ms: 1000 } });
  const env = { ZYLOS_SESSION_GROUP: 'example:room' };
  const declaration = f.read('session_start');
  const run = t.mock.fn(async options => {
    assert.ok(options.timeoutMs > 0 && options.timeoutMs <= 350, options.timeoutMs);
    return { exitCode: 0, stdout: '{"version":1,"text":"Context"}' };
  });
  assert.equal(await emitComponentHook(f.root, declaration, {}, {
    deadline: performance.now() + 850, env, run,
  }), 'Context');
  await assert.rejects(emitComponentHook(f.root, declaration, {}, {
    deadline: performance.now() + 400, env, run,
  }), { code: 'HOOK_TIMEOUT' });
  assert.equal(run.mock.callCount(), 1);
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

function packagedDeclaration(f, name = 'template') {
  const { declarations } = loadComponentShardDeclarations({ zylosDir: f.root });
  return componentShardHook(declarations.find(shard => shard.name === name), f.root);
}

const hook = { hook_id: 'check', entry: 'hook.mjs', timeout_ms: 1000 };
const shard = { name: 'template', order: 10, entry: 'hook.mjs' };
const started = async () => ({ exitCode: 0, stdout: '{"version":1,"text":"Context"}' });

test('the orchestrator reports an approved component shard subprocess timeout', async t => {
  const f = fixture(t, { session_start_shards: [shard] });
  fs.writeFileSync(path.join(f.component, 'hook.mjs'), 'setInterval(() => {}, 1000);');
  const declaration = packagedDeclaration(f);
  approveComponentHook(f.root, declaration, describeComponentHook(declaration).digest, 'all');
  const output = path.join(f.root, 'stdout.txt');
  const fd = fs.openSync(output, 'w');
  try {
    await runSessionStartShard(shard.name, { source: 'startup' }, {
      stdout: { fd }, zylosDir: f.root, tmpdir: f.root, emitBudgetMs: 1500,
    });
  } finally {
    fs.closeSync(fd);
  }

  const timingLog = path.join(process.env.ZYLOS_DIR, 'activity-monitor', 'hook-timing.log');
  assert.match(fs.readFileSync(timingLog, 'utf8'),
    /session-start-orchestrator:shard-template:\[startup\]:status=timeout:.*error=Component_hook_timed_out/);
  assert.match(fs.readFileSync(output, 'utf8'), /session-start shard "template" timed out: Component hook timed out/);
});

test('host hooks work without approvals and use the default scope for their declaration type', async t => {
  for (const enabled of [undefined, false]) {
    const f = fixture(t, { before_send: hook, session_start: hook, session_start_shards: [shard] });
    if (enabled !== undefined) setProfile(f, enabled);
    const legacy = legacyDeclaration(f);
    const invoke = (declaration, group) => emitComponentHook(f.root, declaration, {}, {
      env: { ZYLOS_SESSION_GROUP: group }, run: started,
    });
    for (const group of ['example:room', 'origin', 'telegram:outside']) {
      assert.equal(await invoke(packagedDeclaration(f), group), 'Context');
      assert.equal(await invoke(legacy, group), 'Context');
    }
    assert.equal(await invoke(f.read('session_start'), 'example:room'), 'Context');
    assert.equal(await invoke(f.read('session_start'), 'origin'), '');
    const send = await runBeforeSendHook({ channel: 'example', endpoint: null }, 'message', {
      skillsDir: f.skillsDir, env: { ZYLOS_DIR: f.root }, group: 'example:room',
      run: async () => ({ exitCode: 0, stdout: '{"version":1,"decision":"continue"}' }),
    });
    assert.equal(send.decision, 'continue');
  }
});

test('disabled sandbox preserves a chosen scope after the source changes', async t => {
  const f = fixture(t, { session_start_shards: [shard] });
  setProfile(f, false);
  const declaration = packagedDeclaration(f);
  approveComponentHook(f.root, declaration, describeComponentHook(declaration).digest, ['origin']);
  fs.writeFileSync(path.join(f.component, 'hook.mjs'), '// changed');
  assert.equal(authorizeComponentHook(f.root, declaration, 'example:room'), null);
  assert.ok(authorizeComponentHook(f.root, declaration, 'origin'));
});

test('inspect reports when approval is required and malformed profiles remain closed', async t => {
  const f = fixture(t, { session_start_shards: [shard] });
  const log = t.mock.method(console, 'log', () => {});
  for (const enabled of [false, true]) {
    await sandboxCommand(['hooks', 'inspect', 'example', 'session_start:template'], { root: f.root });
    assert.equal(JSON.parse(log.mock.calls.at(-1).arguments[0]).approvalRequired, enabled);
    setProfile(f, true);
  }
  fs.writeFileSync(setProfile(f, false), '{');
  await assert.rejects(emitComponentHook(f.root, packagedDeclaration(f), {}, {
    env: { ZYLOS_SESSION_GROUP: 'example:room' }, run: started,
  }), { code: 'HOOK_APPROVAL_REQUIRED' });
});

test('sandbox upgrades renew matching script declarations and preserve the chosen scope', t => {
  const f = fixture(t, { before_send: hook, session_start: hook, session_start_shards: [shard] });
  setProfile(f, true);
  const declarations = [f.read('before_send'), f.read('session_start'), packagedDeclaration(f), legacyDeclaration(f)];
  const scope = ['example:approved'];
  const digests = declarations.map(declaration => {
    const { digest } = describeComponentHook(declaration);
    approveComponentHook(f.root, declaration, digest, scope);
    return digest;
  });
  const existingFile = path.join(f.root, 'sandbox/hook-approvals/example.before_send.json');
  fs.writeFileSync(existingFile, JSON.stringify({ version: 1, digest: digests[0], scope }));
  const snapshot = snapshotComponentHookApprovals(f.root, 'example');
  assert.deepEqual(new Set([...snapshot.values()].map(({ approval }) => approval.version)), new Set([1, 2]));
  fs.writeFileSync(path.join(f.component, 'hook.mjs'), '// upgraded');
  const report = renewComponentHookApprovals(f.root, 'example', snapshot);
  assert.deepEqual(report.renewed.sort(), ['before_send', 'session_start', 'session_start:legacy', 'session_start:template']);
  assert.deepEqual(report.needApproval, []);
  for (const [index, declaration] of declarations.entries()) {
    const { approval } = [...snapshotComponentHookApprovals(f.root, 'example').values()]
      .find(record => JSON.stringify(record.declaration) === JSON.stringify(declaration));
    assert.equal(approval.version, 2);
    assert.equal(approval.digest, describeComponentHook(declaration).digest);
    assert.notEqual(approval.digest, digests[index]);
    assert.deepEqual(authorizeComponentHook(f.root, declaration, scope[0]), declaration);
    assert.equal(authorizeComponentHook(f.root, declaration, 'example:outside'), null);
  }
});

test('renewal refuses changed, new, stale, and unbound scripts', async t => {
  const changes = {
    entry: { entry: 'another.mjs' },
    order: { order: 20 },
    budget: { budget: { maxChars: 100 } },
    stale: {},
    unbound: {},
  };
  for (const [reason, change] of Object.entries(changes)) {
    await t.test(reason, t => {
      const f = fixture(t, { session_start_shards: [shard] });
      setProfile(f, true);
      fs.writeFileSync(path.join(f.component, 'another.mjs'), '');
      const original = packagedDeclaration(f);
      const { digest } = describeComponentHook(original);
      approveComponentHook(f.root, original, digest);
      const modify = () => fs.writeFileSync(path.join(f.component, 'hook.mjs'), '// changed');
      if (reason === 'stale') modify();
      const snapshot = snapshotComponentHookApprovals(f.root, 'example');
      f.manifest({ session_start_shards: [{ ...shard, ...change }, { ...shard, name: 'new' }] });
      const report = renewComponentHookApprovals(f.root, 'example', snapshot,
        reason === 'unbound' ? { expectedSourceTreeSha256: 'wrong' } : {});
      assert.deepEqual(report.renewed, []);
      assert.deepEqual(report.needApproval.sort(), ['session_start:new', 'session_start:template']);
      assert.match(report.message, /need approval: /);
      assert.ok(report.inspect.includes('zylos sandbox hooks inspect example session_start:template'));
      assert.throws(() => authorizeComponentHook(f.root, packagedDeclaration(f, 'new'), 'example:room'),
        { code: 'HOOK_APPROVAL_REQUIRED' });
      if (Object.keys(change).length) {
        assert.throws(() => authorizeComponentHook(f.root, packagedDeclaration(f, 'template'), 'example:room'),
          { code: 'HOOK_APPROVAL_REQUIRED' });
      }
    });
  }
});

test('inspect refreshes the source digest while runtime binds the declaration', async t => {
  const f = fixture(t, { session_start_shards: [shard] });
  setProfile(f, true);
  const declaration = packagedDeclaration(f);
  const { digest } = describeComponentHook(declaration);
  approveComponentHook(f.root, declaration, digest, 'all');
  const options = { env: { ZYLOS_SESSION_GROUP: 'origin' }, run: t.mock.fn(started) };
  assert.equal(await emitComponentHook(f.root, declaration, {}, options), 'Context');
  fs.writeFileSync(path.join(f.component, 'hook.mjs'), '// direct change');
  assert.equal(await emitComponentHook(f.root, declaration, {}, options), 'Context');
  assert.equal(options.run.mock.callCount(), 2);
  const log = t.mock.method(console, 'log', () => {});
  await sandboxCommand(['hooks', 'inspect', 'example', 'session_start:template'], { root: f.root });
  const inspection = JSON.parse(log.mock.calls[0].arguments[0]);
  assert.notEqual(inspection.digest, digest);
  assert.equal(inspection.digest, describeComponentHook(declaration).digest);
});

test('renewal preserves a different owner scope recorded after the snapshot', t => {
  const f = fixture(t, { session_start_shards: [shard] });
  setProfile(f, true);
  const declaration = packagedDeclaration(f);
  const { digest } = describeComponentHook(declaration);
  approveComponentHook(f.root, declaration, digest, 'all');
  const snapshot = snapshotComponentHookApprovals(f.root, 'example');
  approveComponentHook(f.root, declaration, digest, ['example:changed']);
  fs.writeFileSync(path.join(f.component, 'hook.mjs'), '// next release');
  const report = renewComponentHookApprovals(f.root, 'example', snapshot);
  assert.deepEqual(report.renewed, []);
  assert.deepEqual(report.needApproval, ['session_start:template']);
  const dir = path.join(f.root, 'sandbox/hook-approvals');
  const file = path.join(dir, fs.readdirSync(dir)[0]);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)).scope, ['example:changed']);
});

test('same-name package and legacy shards retain independent approved scopes', t => {
  const f = fixture(t, {});
  const legacy = legacyDeclaration(f);
  approveComponentHook(f.root, legacy, describeComponentHook(legacy).digest, ['origin']);
  f.manifest({ session_start_shards: [{ ...shard, name: 'legacy' }] });
  const packaged = packagedDeclaration(f, 'legacy');
  approveComponentHook(f.root, packaged, describeComponentHook(packaged).digest, ['example:room']);
  assert.equal(authorizeComponentHook(f.root, packaged, 'origin'), null);
  f.manifest({});
  assert.ok(authorizeComponentHook(f.root, legacy, 'origin'));
  assert.equal(authorizeComponentHook(f.root, legacy, 'example:room'), null);
});

test('upgrading one shard declaration renews its unchanged siblings', async t => {
  const siblings = [shard, { ...shard, name: 'unchanged' }];
  const f = fixture(t, { session_start_shards: siblings });
  setProfile(f, true);
  fs.writeFileSync(path.join(f.component, 'replacement.mjs'), '');
  for (const definition of siblings) {
    const declaration = packagedDeclaration(f, definition.name);
    approveComponentHook(f.root, declaration, describeComponentHook(declaration).digest, 'all');
  }
  const snapshot = snapshotComponentHookApprovals(f.root, 'example');
  f.manifest({ session_start_shards: [{ ...shard, entry: 'replacement.mjs' }, siblings[1]] });
  const report = renewComponentHookApprovals(f.root, 'example', snapshot);
  assert.deepEqual(report.renewed, ['session_start:unchanged']);
  assert.deepEqual(report.needApproval, ['session_start:template']);
  const options = { env: { ZYLOS_SESSION_GROUP: 'example:room' }, run: t.mock.fn(started) };
  await assert.rejects(emitComponentHook(f.root, packagedDeclaration(f), {}, options), { code: 'HOOK_APPROVAL_REQUIRED' });
  assert.equal(await emitComponentHook(f.root, packagedDeclaration(f, 'unchanged'), {}, options), 'Context');
  assert.equal(options.run.mock.callCount(), 1);
});

test('a matching v1 approval migrates atomically and preserves its exact scope', t => {
  const f = fixture(t, { before_send: hook });
  setProfile(f, true);
  const declaration = f.read('before_send');
  const scope = ['example:approved'];
  const approved = f.approve('before_send', scope);
  const file = path.join(f.root, 'sandbox/hook-approvals/example.before_send.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1, digest: approved.digest, scope }));
  assert.equal(authorizeComponentHook(f.root, declaration, 'example:outside'), null);
  assert.equal(JSON.parse(fs.readFileSync(file)).version, 1);
  assert.deepEqual(authorizeComponentHook(f.root, declaration, scope[0]), declaration);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), approved);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), [path.basename(file)]);
  fs.symlinkSync('hook.mjs', path.join(f.component, 'unrelated-link'));
  assert.deepEqual(authorizeComponentHook(f.root, declaration, scope[0]), declaration);
});

test('a mismatched v1 approval is refused and left intact', t => {
  const f = fixture(t, { before_send: hook });
  setProfile(f, true);
  const { digest } = f.approve('before_send');
  const file = path.join(f.root, 'sandbox/hook-approvals/example.before_send.json');
  const original = JSON.stringify({ version: 1, digest, scope: 'own_channel' });
  fs.writeFileSync(file, original);
  fs.writeFileSync(path.join(f.component, 'hook.mjs'), '// changed since approval');
  assert.throws(() => authorizeComponentHook(f.root, f.read('before_send'), 'example:room'),
    { code: 'HOOK_APPROVAL_REQUIRED' });
  assert.equal(fs.readFileSync(file, 'utf8'), original);
});

test('a matching v1 approval remains usable when atomic replacement fails', t => {
  const f = fixture(t, { before_send: hook });
  setProfile(f, true);
  const { digest } = f.approve('before_send');
  const file = path.join(f.root, 'sandbox/hook-approvals/example.before_send.json');
  const original = JSON.stringify({ version: 1, digest, scope: 'own_channel' });
  fs.writeFileSync(file, original);
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === file) throw Object.assign(new Error('Disk full'), { code: 'ENOSPC' });
    return rename(from, to);
  });
  const log = t.mock.method(console, 'error', () => {});
  const declaration = f.read('before_send');
  assert.deepEqual(authorizeComponentHook(f.root, declaration, 'example:room'), declaration);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), [path.basename(file)]);
  assert.match(log.mock.calls[0].arguments[0], /Could not migrate.*ENOSPC/);
});
