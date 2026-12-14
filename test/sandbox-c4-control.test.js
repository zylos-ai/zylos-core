import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { CONFIG_FILE, ZYLOS_DIR } from '../cli/lib/config.js';
import { resolveControlTarget } from '../cli/lib/sandbox/c4-group-scope.js';
import { c4HostRoutes } from '../cli/lib/sandbox/c4-host-routes.js';
import { rpcError } from '../cli/lib/sandbox/gateway-http.js';
import { allows } from '../cli/lib/sandbox/policy.js';
import { defaultProfile } from '../skills/dashboard/public/js/wb/sandbox-profile.js';
import { writeProfile } from '../skills/dashboard/src/lib/sandbox/files.js';
import { SKILLS_DIR } from '../skills/comm-bridge/scripts/c4-config.js';
import {
  attachSessionHost, close, detachSessionHost, getDb, getNextPendingControl, insertConversation, registerChannelNamespace,
} from '../skills/comm-bridge/scripts/c4-db.js';

const worker = fileURLToPath(new URL('../cli/lib/sandbox/c4-host-worker.js', import.meta.url));
const savePermissions = (component, allowActions, hostedTargets = []) => {
  const profile = { ...defaultProfile(component), enabled: true, control: { allowActions, hostedTargets } };
  writeProfile(ZYLOS_DIR, profile);
  return profile;
};

// Run via scripts/run-node-tests.js when changing the sandbox control worker or C4 control insertion.
// Skip when neither area is affected. Coverage ends at authorization and queue insertion.
// Run under a dedicated test system user with isolated HOME, ZYLOS_DIR, PM2_HOME and a short TMPDIR.
// Use a private tmux socket, a dedicated test database and TZ=Asia/Singapore. Verify the paths
// and targets before running to keep the test and worker away from live resources.
test('sandbox control worker queues a notice for its own group with the acknowledgment the caller chose', t => {
  t.after(close);
  savePermissions('fixture', ['enqueue']);
  for (const component of ['fixture', 'other']) {
    mkdirSync(path.join(SKILLS_DIR, component), { recursive: true });
    registerChannelNamespace(component, component);
    insertConversation('in', component, 'fixture', 'known group', { groupName: 'group', status: 'failed' });
  }

  const content = 'Component maintenance is complete.';
  const enqueue = (group, options = {}) => spawnSync(process.execPath, [worker, 'control', 'fixture'], {
    input: JSON.stringify({ group, content, noAckSuffix: false, ackDeadline: null, ...options }),
    encoding: 'utf8', timeout: 5000,
  });
  const db = getDb();
  const count = () => db.prepare('SELECT count(*) AS count FROM control_queue').get().count;
  const row = id => db.prepare(`SELECT session_group, raw_content, content, priority, status,
    ack_deadline_at - created_at AS window FROM control_queue WHERE id = ?`).get(id);
  const rejected = (result, code) => {
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.match(result.stderr, new RegExp(code));
    assert.equal(count(), 0);
  };
  const queued = result => {
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    const { ok, id } = JSON.parse(result.stdout);
    assert.equal(ok, true);
    return id;
  };

  rejected(enqueue('other:group', { noAckSuffix: true }), 'SANDBOX_RPC_FAILED');
  // Without either option the agent must acknowledge, which needs a deadline, exactly as on the host.
  rejected(enqueue('fixture:group'), 'ACK_DEADLINE_REQUIRED');

  const plain = queued(enqueue('fixture:group', { noAckSuffix: true }));
  assert.deepEqual(row(plain), {
    session_group: 'fixture:group', raw_content: content, content, priority: 3, status: 'pending', window: null,
  });

  const acknowledged = queued(enqueue('fixture:group', { ackDeadline: 120 }));
  const stored = row(acknowledged);
  assert.match(stored.content, new RegExp(`^${content} ---- ack via: node \\S+c4-control\\.js ack --id ${acknowledged}$`));
  assert.deepEqual({ ...stored, content: undefined }, {
    session_group: 'fixture:group', raw_content: content, content: undefined, priority: 3, status: 'pending', window: 120,
  });
  // The identical pending notice above is superseded by the newer one, as on the host.
  assert.equal(row(plain).status, 'superseded');

  const both = queued(enqueue('fixture:group', { noAckSuffix: true, ackDeadline: 60 }));
  assert.deepEqual(row(both), {
    session_group: 'fixture:group', raw_content: content, content, priority: 3, status: 'pending', window: 60,
  });
});

test('sandbox control routes and worker resolve targets by session mode', async t => {
  t.after(close);
  mkdirSync(path.dirname(CONFIG_FILE), { recursive: true });
  const configure = mode => writeFileSync(CONFIG_FILE, mode);
  configure('{"session_mode":"multi"}');
  // Use a namespace whose name differs from the sandbox component's name.
  const component = 'notify';
  let profile = savePermissions(component, ['enqueue']);
  for (const [name, namespace] of [[component, 'mapped'], ['external', 'foreign']]) {
    mkdirSync(path.join(SKILLS_DIR, name), { recursive: true });
    registerChannelNamespace(name, namespace);
  }
  insertConversation('in', component, 'fixture', 'known group', { groupName: 'own', status: 'failed' });
  insertConversation('in', component, 'fixture', 'hosted group', { groupName: 'hosted', status: 'failed' });
  insertConversation('in', component, 'fixture', 'another hosted group', { groupName: 'hosted-other', status: 'failed' });
  insertConversation('in', 'external', 'other', 'foreign group', { groupName: 'known', status: 'failed' });
  attachSessionHost('mapped:hosted', 'foreign:known', 'origin');
  attachSessionHost('mapped:hosted-other', 'foreign:known', 'origin');

  const route = c4HostRoutes(ZYLOS_DIR).get('/c4/control');
  const content = 'Sandbox control target test';
  let refusal;
  const request = (group, overrides = {}, admit = async (grant, action, rejection) => {
    assert.equal(action, 'c4.control');
    if (allows(profile, grant)) return;
    refusal = { action, ...rejection };
    throw rpcError(403, rejection?.reasonCode ?? 'SANDBOX_PERMISSION_DENIED');
  }) => route({
    component,
    data: { action: 'enqueue', group, content, noAckSuffix: true, ...overrides },
    deny: (action, code) => {
      assert.equal(action, 'c4.control');
      throw rpcError(403, code);
    },
    admit,
  });
  const run = spec => spawnSync(spec.file, spec.args, {
    input: spec.input, env: spec.env, encoding: 'utf8', timeout: 5000,
  });
  const count = () => getDb().prepare('SELECT count(*) AS count FROM control_queue').get().count;
  const disallowed = () => assert.fail('A rejected request must not reach admission');
  async function allowed(group, target) {
    assert.equal((await resolveControlTarget(component, group))?.sessionGroup, target);
    const spec = await request(group);
    assert.equal(JSON.parse(spec.input).group, group);
    const result = run(spec);
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    const { ok, id } = JSON.parse(result.stdout);
    assert.equal(ok, true);
    const queued = getNextPendingControl(undefined, { sessionGroups: [target] });
    assert.equal(queued?.id, id);
    assert.equal(queued.session_group, target);
    assert.equal(queued.content, content);
  }
  async function denied(group, previousSpec) {
    const before = count();
    assert.equal(await resolveControlTarget(component, group), null);
    await assert.rejects(request(group, {}, disallowed), { status: 403, code: 'CROSS_CHANNEL_FORBIDDEN' });
    // Invoke the worker directly, or replay a route-approved request after a mode change.
    const result = run(previousSpec ?? {
      file: process.execPath, args: [worker, 'control', component],
      input: JSON.stringify({ group, content, noAckSuffix: true }), env: process.env,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /SANDBOX_RPC_FAILED/);
    assert.equal(count(), before);
  }

  configure('{"session_mode":"single"}');
  await t.test('explicit Origin is queued for Origin', async () => {
    await allowed('origin', 'origin');
  });
  await t.test('a new group in the mapped namespace is queued for Origin', async () => {
    await allowed('mapped:new', 'origin');
  });
  await t.test('foreign namespaces and invalid targets are refused', async () => {
    await denied('foreign:known');
    await denied('notify:new');
    await denied('mapped:');
  });
  await t.test('only ordinary enqueue controls are allowed', async () => {
    const before = count();
    for (const overrides of [{ content: ' [KEYSTROKE]Enter' }, { action: 'list' }]) {
      await assert.rejects(request('origin', overrides, disallowed), { status: 403, code: 'CONTROL_ACTION_FORBIDDEN' });
    }
    assert.equal(count(), before);
  });
  await t.test('admission rejects forbidden or rate-limited requests', async () => {
    const before = count();
    for (const [status, code] of [[403, 'SANDBOX_PERMISSION_DENIED'], [429, 'SANDBOX_RPC_LIMIT']]) {
      await assert.rejects(request('origin', {}, async (grant, action) => {
        assert.deepEqual(grant, { source: 'control', key: 'enqueue' });
        assert.equal(action, 'c4.control');
        throw rpcError(status, code);
      }), { status, code });
    }
    assert.equal(count(), before);
  });

  const approvedInSingle = await request('origin');
  configure('{"session_mode":"multi"}');
  await t.test('a previously approved Origin request is refused in multi mode', async () => {
    await denied('origin', approvedInSingle);
  });
  await t.test('multi mode queues for the existing owned group', async () => {
    await allowed('mapped:own', 'mapped:own');
  });
  await t.test('multi mode refuses foreign and unknown groups', async () => {
    for (const group of ['foreign:known', 'mapped:new']) await denied(group);
  });

  await t.test('hosted grants are exact and the worker rechecks current hosting and permissions', async () => {
    profile = savePermissions(component, []);
    const group = 'mapped:hosted';
    const expectHostedRefusal = async target => {
      await assert.rejects(request(target), { status: 403, code: 'CROSS_CHANNEL_FORBIDDEN' });
      assert.deepEqual(refusal, { action: 'c4.control', target, reasonCode: 'CROSS_CHANNEL_FORBIDDEN', grantable: true });
    };
    await expectHostedRefusal(group);
    profile = savePermissions(component, [], [group, 'mapped:own', 'mapped:new', 'foreign:known']);
    await allowed(group, 'foreign:known');
    await expectHostedRefusal('mapped:hosted-other');
    await assert.rejects(request('mapped:own'), { status: 403, code: 'SANDBOX_PERMISSION_DENIED' });
    for (const target of ['origin', 'foreign:known', 'mapped:new']) await denied(target);
    for (const overrides of [{ content: ' [KEYSTROKE]Enter' }, ...['get', 'ack', 'expire'].map(action => ({ action }))]) {
      await assert.rejects(request(group, overrides, disallowed), { status: 403, code: 'CONTROL_ACTION_FORBIDDEN' });
    }

    const admitted = await request(group);
    const rejectBeforeInsert = () => {
      const before = count();
      const result = run(admitted);
      assert.ifError(result.error);
      assert.equal(result.status, 1, result.stderr);
      assert.equal(count(), before);
    };
    profile = savePermissions(component, ['enqueue']);
    await expectHostedRefusal(group);
    rejectBeforeInsert();
    profile = savePermissions(component, [], [group]);
    attachSessionHost(group, 'origin', 'origin');
    const redirected = run(admitted);
    assert.ifError(redirected.error);
    assert.equal(redirected.status, 0, redirected.stderr);
    const redirectedId = JSON.parse(redirected.stdout).id;
    assert.equal(getDb().prepare('SELECT session_group FROM control_queue WHERE id = ?').get(redirectedId)?.session_group, 'origin');
    detachSessionHost(group);
    rejectBeforeInsert();
    assert.deepEqual(profile.control.hostedTargets, [group]);
    attachSessionHost(group, 'foreign:known', 'origin');
    profile = savePermissions(component, ['enqueue']);
  });

  await t.test('missing or unreadable mode keeps multi-mode restrictions', async () => {
    for (const config of ['{}', '{']) {
      configure(config);
      await allowed('mapped:own', 'mapped:own');
      for (const group of ['origin', 'foreign:known', 'mapped:new', 'mapped:hosted']) await denied(group);
    }
  });
});
