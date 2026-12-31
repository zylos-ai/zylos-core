import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test, { mock } from 'node:test';
import { withComponentAdmission } from '../sandbox/admission.js';
import { begin } from '../sandbox/component-operation.js';
import { componentUpgradeAdmin, createComponentUpgrades, notifyComponentUpgradeApproval } from '../sandbox/component-upgrades.js';
import { hashUpgradeProfile, readComponentProfile } from '../sandbox/profile.js';
import { prepareComponentStaging } from '../sandbox/staging.js';
import { commitComponentUpgrade } from '../sandbox/upgrade-transaction.js';
import { notifyComponentUpgradeFailure } from '../upgrade-failure.js';
import { approveComponentHook, describeComponentHook } from '../component-hook-approvals.js';
import { componentShardHook, loadComponentShardDeclarations } from '../../../skills/activity-monitor/scripts/shard-registry.js';
import { emitComponentHook } from '../../../skills/activity-monitor/scripts/component-session-start.js';
import { OPS_NOTICE_OFF } from '../../../skills/comm-bridge/scripts/c4-owner-alert.js';

const name = 'channel';
const manifest = extra => '---\nname: channel\nversion: 1.0.0\n' + (extra || '') + '---\n';
const hook = 'lifecycle:\n  hooks:\n    post-upgrade: upgrade.js\n';

function fixture(t, { before = '', after = before, prepare, install, now, notify, notifyFailure, notifySuccess,
  log = () => {}, transaction, beforeCommit, commitResult, commitOutcome, syncRuntimeHooks = async () => ({}) } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zu-')));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const live = path.join(root, '.claude/skills', name);
  const profileDirectory = path.join(root, 'sandbox/profiles/components');
  const registry = path.join(root, '.zylos/components.json');
  fs.mkdirSync(live, { recursive: true });
  fs.mkdirSync(profileDirectory, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.dirname(registry));
  fs.writeFileSync(registry, JSON.stringify({ [name]: { version: '1.0.0' } }));
  fs.writeFileSync(path.join(live, 'SKILL.md'), manifest(before));
  fs.writeFileSync(path.join(live, 'upgrade.js'), 'console.log("upgraded");');
  const profile = {
    schemaVersion: 1, kind: 'component', name, enabled: true, autoUpgrade: true,
    mount: { extraReadOnly: [], extraReadWrite: [], persistentHome: false },
    env: { allowNames: [] }, network: { allowDomains: [] }, dashboardApi: [],
    messaging: { outboundChannels: [] }, control: { allowActions: [] },
    publicWeb: { enabled: false, routes: [] }, hooks: { approved: [] },
  };
  function saveProfile(changes) {
    fs.writeFileSync(path.join(profileDirectory, name + '.json'), JSON.stringify({ ...profile, ...changes }), { mode: 0o600 });
  }
  saveProfile();
  const effects = { installs: 0, commits: 0 };
  const jobs = createComponentUpgrades(root, {
    now, notify, notifyFailure, notifySuccess, log, syncRuntimeHooks,
    prepare: prepare ?? (async (root, name, opId) => {
      const staged = await prepareComponentStaging({ root, name, opId }, {
        acquire: async (_source, directory) => {
          fs.writeFileSync(path.join(directory, 'SKILL.md'), manifest(after).replace('1.0.0', '1.0.1'));
          fs.writeFileSync(path.join(directory, 'upgrade.js'), 'console.log("upgraded");');
          fs.writeFileSync(path.join(directory, 'before.js'), 'console.log("preparing");');
          return { success: true };
        },
      });
      return { staged, current: '1.0.0', latest: '1.0.1' };
    }),
    install: input => {
      effects.installs += 1;
      return install?.({ ...input, saveProfile, registry });
    },
    commit: async (root, name, args) => {
      beforeCommit?.(args.targetProfile);
      if (transaction) return commitComponentUpgrade(root, name, args, transaction);
      withComponentAdmission(root, name, args.checkEligibility);
      effects.commits += 1;
      effects.hooks = [args.preUpgrade, args.postUpgrade, args.rollback];
      effects.targetProfile = args.targetProfile;
      return commitOutcome ? commitOutcome(args) : commitResult;
    },
  });
  const status = async phase => {
    const deadline = performance.now() + 10_000;
    while (performance.now() < deadline) {
      const state = jobs.status(name);
      if (state.phase === phase) return state;
      await delay(5);
    }
    const state = jobs.status(name);
    if (state.phase === phase) return state;
    assert.fail(`Timed out waiting for phase "${phase}": ${JSON.stringify(state)}`);
  };
  return { root, live, jobs, status, effects, saveProfile };
}

test('staging cleanup preserves an active switch and continues cleaning other components', async t => {
  const { root, jobs } = fixture(t, { now: () => Date.now() + 60 * 60 * 1000 });
  const opId = 'switch-00000000-0000-4000-8000-000000000001';
  const active = path.join(root, '.zylos/staging', name + '-' + opId);
  const abandoned = path.join(root, '.zylos/staging', 'other-' + opId);
  for (const directory of [active, abandoned]) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  }
  begin(root, name, { kind: 'switch', opId, phase: 'preparing', initiator: 'cli', request: {} });

  await jobs.reapAbandonedStaging();
  assert.equal(fs.existsSync(active), true);
  assert.equal(fs.existsSync(abandoned), false);
});

test('automatic upgrades require opt-in and reject a duplicate preparation', async t => {
  const { jobs, status, saveProfile, effects } = fixture(t, { before: hook });
  saveProfile({ autoUpgrade: false });
  assert.throws(() => jobs.request(name, { automatic: true }), { status: 403 });
  saveProfile({ autoUpgrade: true });
  jobs.request(name, { automatic: true });
  assert.throws(() => jobs.request(name, { automatic: true }), { status: 409, code: 'UPGRADE_IN_PROGRESS' });
  await status('upgraded');
  assert.equal(effects.installs, 1);
  assert.equal(effects.commits, 1);
  assert.deepEqual(effects.hooks, [undefined, 'upgrade.js', undefined]);
});

test('the admin request forwards a boolean automatic option and enforces opt-in', async t => {
  const { jobs, status, saveProfile } = fixture(t);
  const admin = componentUpgradeAdmin(jobs);
  const request = automatic => admin('/admin/upgrade/request', { name, options: { automatic } });
  assert.throws(() => request('yes'), { status: 400, code: 'INVALID_UPGRADE_OPTIONS' });
  saveProfile({ autoUpgrade: false });
  assert.throws(() => request(true), { status: 403, code: 'AUTO_UPGRADE_DISABLED' });
  saveProfile({ autoUpgrade: true });
  assert.equal(request(true).status, 202);
  await status('upgraded');
});

const fixtureCommandEntryError = {
  code: 'BIN_ENTRY_UPDATE_FAILED', commands: ['demo-cli'],
  message: 'Could not update demo-cli. Run zylos doctor. The next component operation will rebuild command entries.',
};
for (const [automatic, phase, expected, commandEntryError] of [
  [true, 'upgraded', 1],
  [false, 'upgraded', 0],
  [true, 'restart_pending', 0],
  [true, 'upgraded', 1, fixtureCommandEntryError],
  [true, 'restart_pending', 1, fixtureCommandEntryError],
]) {
  test(`sandbox ${automatic ? 'automatic' : 'manual'} ${phase} ${commandEntryError ? 'with' : 'without'} an entry error queues ${expected} success notices`, async t => {
    const notices = [];
    const logs = [];
    const { jobs, status } = fixture(t, {
      commitResult: { status: phase, commandEntryError },
      notifySuccess(notice) {
        notices.push(notice);
        throw new Error('delivery failed');
      },
      log: message => logs.push(message),
    });
    jobs.request(name, { automatic });
    const completed = await status(phase);
    assert.equal(completed.failure, undefined);
    assert.deepEqual(completed.commandEntryError, commandEntryError);
    assert.deepEqual(notices, expected ? [{ name, current: '1.0.0', latest: '1.0.1',
      ...(commandEntryError && { commandEntryError }) }] : []);
    assert.equal(logs.some(message => message.includes('success notification failed')), expected === 1);
  });
}

for (const automatic of [false, true]) {
  for (const declared of [true, false]) {
    test(`sandbox upgrade keeps persistent HOME ${declared ? "on" : "off"} without approval (automatic = ${automatic})`, async t => {
      const approvals = [];
      const { jobs, status, effects } = fixture(t, {
        after: declared ? 'sandbox:\n  persistent_home: true\n' : '',
        notify: approval => approvals.push(approval),
      });
      jobs.request(name, { automatic });
      const upgraded = await status('upgraded');
      assert.deepEqual(approvals, []);
      assert.equal(effects.targetProfile.mount.persistentHome, declared);
      assert.equal(upgraded.binding.targetProfileHash, hashUpgradeProfile(effects.targetProfile));
    });
  }
}

test('persistent HOME stays enabled when a sandbox upgrade removes the declaration', async t => {
  const { jobs, status, effects, saveProfile } = fixture(t, {
    before: 'sandbox:\n  persistent_home: true\n', after: '',
  });
  saveProfile({ mount: { extraReadOnly: [], extraReadWrite: [], persistentHome: true } });
  jobs.request(name);
  await status('upgraded');
  assert.equal(effects.targetProfile.mount.persistentHome, true);
});

test('upgrade plan uses lifecycle entries from the staged manifest', async t => {
  const before = hook + '    pre-upgrade: upgrade.js\n';
  const after = hook + '    pre-upgrade: before.js\n    rollback: upgrade.js\n';
  const { jobs, status, effects } = fixture(t, { before, after });
  jobs.request(name);
  const { opId, approval } = await status('awaiting_approval');
  assert.ok(approval.reasons.includes('declarations_changed'));
  assert.equal(approval.preUpgrade, 'before.js');
  assert.equal(approval.rollback, 'upgrade.js');
  jobs.approve(name, opId);
  await status('upgraded');
  assert.deepEqual(effects.hooks, ['before.js', 'upgrade.js', 'upgrade.js']);
});

for (const [reason, install] of [
  ['AUTO_UPGRADE_DISABLED', ({ saveProfile }) => saveProfile({ autoUpgrade: false })],
  ['SANDBOX_DISABLED', ({ saveProfile }) => saveProfile({ enabled: false })],
  ['COMPONENT_NOT_INSTALLED', ({ registry }) => fs.writeFileSync(registry, '{}')],
  ['UPGRADE_DIGEST_CHANGED', ({ root, staging }) =>
    fs.appendFileSync(path.join(root, '.zylos/staging', staging, 'SKILL.md'), 'changed')],
]) {
  test('gate two aborts an upgrade after ' + reason, async t => {
    const { jobs, status, effects, live, root } = fixture(t, { install });
    const { opId } = jobs.request(name, { automatic: true });
    assert.equal((await status('failed')).failure, reason);
    assert.deepEqual(effects, { installs: 1, commits: 0 });
    assert.equal(fs.readFileSync(path.join(live, 'SKILL.md'), 'utf8'), manifest());
    assert.equal(fs.existsSync(path.join(root, '.zylos/staging', name + '-' + opId)), false);
  });
}

for (const [reason, after] of [
  ['permissions_added', 'sandbox:\n  domains: [example.org]\n'],
  ['script_hooks', 'hooks:\n  Stop:\n    - type: command\n      command: node upgrade.js\n'],
  ['declarations_changed', hook],
]) {
  test('owner approval precedes npm install for ' + reason, async t => {
    const notifications = [];
    const { jobs, status, effects } = fixture(t, { after, notify: preview => notifications.push(preview) });
    jobs.request(name, { automatic: true });
    const pending = await status('awaiting_approval');
    assert.ok(pending.approval.reasons.includes(reason));
    assert.deepEqual(Object.keys(pending.binding), ['artifactSha256', 'sourceTreeSha256', 'targetProfileHash']);
    assert.deepEqual(notifications, [pending]);
    assert.equal(effects.installs, 0);
    assert.throws(() => jobs.approve(name, 'another-operation'), { status: 409 });
    jobs.approve(name, pending.opId);
    await status('upgraded');
    assert.equal(effects.commits, 1);
    if (reason === 'permissions_added') assert.deepEqual(effects.targetProfile.network.allowDomains, ['example.org']);
  });
}

test('an upgrade can accept or decline a newly requested public wildcard', async t => {
  const before = 'sandbox:\n  domains: [example.org]\n';
  const after = 'sandbox:\n  domains: [example.org, "*"]\n';
  for (const decline of [[], ['domain:*']]) {
    const { jobs, status, effects, saveProfile } = fixture(t, { before, after });
    saveProfile({ network: { allowDomains: ['example.org'] } });
    jobs.request(name, { automatic: true });
    const { opId, approval } = await status('awaiting_approval');
    assert.deepEqual(approval.reasons, ['permissions_added']);
    assert.deepEqual(approval.items, [{ id: 'domain:*', kind: 'domain', value: '*' }]);
    assert.equal(effects.installs, 0);
    jobs.approve(name, opId, { decline });
    await status('upgraded');
    assert.deepEqual(effects.targetProfile.network.allowDomains, decline.length ? ['example.org'] : ['example.org', '*']);
  }
});

test('with proxy resolution on, a newly requested listed domain is marked and can be declined', async t => {
  const before = 'sandbox:\n  domains: [example.org]\n';
  const after = 'sandbox:\n  domains: [example.org, api.example.net, "*"]\n';
  for (const decline of [[], ['domain:api.example.net']]) {
    const { jobs, status, effects, saveProfile } = fixture(t, { before, after });
    saveProfile({ network: { allowDomains: ['example.org'], proxyResolve: true } });
    jobs.request(name, { automatic: true });
    const { opId, approval } = await status('awaiting_approval');
    assert.deepEqual(approval.items, [
      { id: 'domain:api.example.net', kind: 'domain', value: 'api.example.net', proxyResolve: true },
      { id: 'domain:*', kind: 'domain', value: '*' },
    ]);
    jobs.approve(name, opId, { decline: [...decline, 'domain:*'] });
    await status('upgraded');
    assert.deepEqual(effects.targetProfile.network,
      { allowDomains: decline.length ? ['example.org'] : ['example.org', 'api.example.net'], proxyResolve: true });
  }
});

const approvalPreview = {
  name, current: '1.0.0', latest: '1.0.1', opId: 'upgrade-operation',
  binding: { artifactSha256: 'a'.repeat(64) },
  approval: {
    reasons: ['permissions_added', 'declarations_changed', 'script_hooks'],
    items: [
      { id: 'env:API_TOKEN', kind: 'env', value: 'API_TOKEN' },
      { id: 'domain:example.org', kind: 'domain', value: 'example.org', proxyResolve: true },
      { id: 'domain:*', kind: 'domain', value: '*' },
      { id: 'route:/channel', kind: 'route', value: '/channel' },
      { id: 'dashboard:messages.read@channel', kind: 'dashboard', value: { action: 'messages.read', scope: { channel: name } } },
      { id: 'dashboard:groups.counts', kind: 'dashboard', value: { action: 'groups.counts' } },
    ],
  },
};

test('a queued upgrade approval sends the agent a summary and skips the owner fallback', async t => {
  const execute = t.mock.fn(async () => ({ stdout: JSON.stringify({ ok: true, action: 'queued' }) }));
  const notifyOwner = t.mock.fn();
  await notifyComponentUpgradeApproval(approvalPreview, { execute, notifyOwner });

  assert.equal(execute.mock.callCount(), 1);
  assert.equal(notifyOwner.mock.callCount(), 0);
  const [file, [script, ...args]] = execute.mock.calls[0].arguments;
  assert.equal(file, process.execPath);
  assert.equal(path.basename(script), 'c4-receive.js');
  assert.deepEqual(args.slice(0, -1), ['--no-reply', '--priority', '2', '--json', '--content']);
  const prompt = args.at(-1);
  assert.match(prompt, /Sandbox component channel.*1\.0\.0 → 1\.0\.1/);
  assert.match(prompt, /additional permissions/i);
  assert.match(prompt, /declarations.*changed/i);
  assert.match(prompt, /hooks.*run code/i);
  for (const { id } of approvalPreview.approval.items) {
    assert.ok(prompt.split('\n').some(line => line.startsWith('- ') && line.endsWith(`[${id}]`)), id);
  }
  assert.match(prompt, /messages\.read \(channel channel\)/);
  assert.match(prompt, /all public domains .*\[domain:\*\]/);
  const line = id => prompt.split('\n').find(text => text.endsWith(`[${id}]`));
  assert.match(line('domain:example.org'), /upstream proxy resolves and connects to this domain.*local or private/);
  assert.doesNotMatch(line('domain:*'), /upstream proxy/);
  assert.match(prompt, /--decline <id> once for every permission/);
  assert.match(prompt, /Never infer consent/);
  assert.match(prompt, /Declaration changes and hooks.*cannot be declined individually/);
  assert.match(prompt, /30 minutes/);
  assert.match(prompt, /start the owner-facing message with the component name/i);
  assert.match(prompt, /omit sandbox terminology/i);
  assert.ok(prompt.includes('zylos sandbox upgrade-status channel'));
  assert.ok(prompt.includes('zylos sandbox upgrade-approve channel upgrade-operation'));
  assert.doesNotMatch(prompt, /[a-f0-9]{64}|"binding"|"approval":/i);
});

const scopedDashboard = '  dashboard_api:\n    - action: schedules.read\n      scope: own_channel\n';
const twoDashboardGrants = 'sandbox:\n' + scopedDashboard + '    - groups.counts\n';
const declineSchedule = ['dashboard:schedules.read@channel'];
const approveRoute = '/admin/upgrade/approve';

test('partial approval accepts groups.counts after rejecting a decline for retired stream.read', async t => {
  const { jobs, status, effects } = fixture(t, {
    after: 'sandbox:\n  dashboard_api: [groups.counts, usage.read]\n',
  });
  const admin = componentUpgradeAdmin(jobs);
  jobs.request(name);
  const pending = await status('awaiting_approval');
  const request = { name, opId: pending.opId };
  const decline = ['dashboard:usage.read'];
  assert.throws(() => admin(approveRoute, { ...request, decline: [...decline, 'dashboard:stream.read'] }),
    { status: 400, code: 'UPGRADE_DECLINE_UNKNOWN' });
  assert.deepEqual(jobs.status(name), pending);
  assert.equal(effects.installs, 0);

  assert.equal(admin(approveRoute, { ...request, decline }).status, 202);
  const { approval } = await status('upgraded');
  assert.deepEqual(approval.declined, decline);
  assert.deepEqual(effects.targetProfile.dashboardApi, [{ action: 'groups.counts' }]);
});

for (const declared of [true, false]) {
  test(`partial approval commits only accepted Dashboard grants and binds persistent HOME ${declared ? "on" : "off"}`, async t => {
    const { jobs, status, effects } = fixture(t, { after: twoDashboardGrants + (declared ? '  persistent_home: true\n' : '') });
    const admin = componentUpgradeAdmin(jobs);
    jobs.request(name);
    const pending = await status('awaiting_approval');
    assert.deepEqual(pending.approval.items, [
      { id: declineSchedule[0], kind: 'dashboard', value: { action: 'schedules.read', scope: { channel: name } } },
      { id: 'dashboard:groups.counts', kind: 'dashboard', value: { action: 'groups.counts' } },
    ]);
    assert.equal(pending.approval.declined, undefined);
    assert.equal(admin(approveRoute, { name, opId: pending.opId, decline: declineSchedule }).status, 202);
    const upgraded = await status('upgraded');
    assert.deepEqual(effects.targetProfile.dashboardApi, [{ action: 'groups.counts' }]);
    assert.equal(effects.targetProfile.mount.persistentHome, declared);
    assert.deepEqual(upgraded.approval.grants.dashboardApi, effects.targetProfile.dashboardApi);
    assert.deepEqual(upgraded.approval.items, pending.approval.items);
    assert.deepEqual(upgraded.approval.declined, declineSchedule);
    assert.equal(upgraded.binding.targetProfileHash, hashUpgradeProfile(effects.targetProfile));
    assert.notEqual(upgraded.binding.targetProfileHash, pending.binding.targetProfileHash);
  });
}

test('invalid decline input leaves the staged upgrade awaiting approval', async t => {
  const { jobs, status, effects } = fixture(t, { after: twoDashboardGrants });
  const admin = componentUpgradeAdmin(jobs);
  jobs.request(name);
  const pending = await status('awaiting_approval');
  for (const decline of [null, declineSchedule[0], {}, [declineSchedule[0], 1]]) {
    assert.throws(() => admin(approveRoute, { name, opId: pending.opId, decline }),
      { status: 400, code: 'INVALID_UPGRADE_DECLINE' });
  }
  assert.throws(() => admin(approveRoute, { name, opId: pending.opId, decline: [...declineSchedule, 'domain:absent.org'] }),
    { status: 400, code: 'UPGRADE_DECLINE_UNKNOWN' });
  assert.deepEqual(jobs.status(name), pending);
  assert.equal(effects.installs, 0);
});

test('partial approval rejects a target profile changed before the commit eligibility check', async t => {
  const { jobs, status, effects } = fixture(t, {
    after: twoDashboardGrants,
    beforeCommit: profile => profile.dashboardApi.push({ action: 'schedules.read', scope: { channel: name } }),
  });
  jobs.request(name);
  const { opId } = await status('awaiting_approval');
  jobs.approve(name, opId, { decline: declineSchedule });
  assert.equal((await status('failed')).failure, 'UPGRADE_DIGEST_CHANGED');
  assert.equal(effects.installs, 1);
  assert.equal(effects.commits, 0);
});

test('declining all new public routes preserves the previous enabled flag and routes', async t => {
  for (const enabled of [false, true]) {
    await t.test(`public web previously enabled = ${enabled}`, async t => {
      const { jobs, status, effects, saveProfile } = fixture(t, {
        after: 'sandbox:\n  public_web:\n    routes: [/new]\n',
      });
      const publicWeb = { enabled, routes: ['/existing'] };
      saveProfile({ publicWeb });
      jobs.request(name);
      const { opId } = await status('awaiting_approval');
      jobs.approve(name, opId, { decline: ['route:/new'] });
      await status('upgraded');
      assert.deepEqual(effects.targetProfile.publicWeb, publicWeb);
    });
  }
});

test('unchanged permission requests do not reappear when the current profile omits them', async t => {
  const before = 'sandbox:\n' + scopedDashboard;
  const { jobs, status, effects } = fixture(t, { before, after: before + '  domains: [example.org]\n' });
  jobs.request(name);
  const { opId, approval } = await status('awaiting_approval');
  assert.deepEqual(approval.items, [{ id: 'domain:example.org', kind: 'domain', value: 'example.org' }]);
  jobs.approve(name, opId);
  await status('upgraded');
  assert.deepEqual(effects.targetProfile.dashboardApi, []);
  assert.deepEqual(effects.targetProfile.network.allowDomains, ['example.org']);
});

test('dependency staging for a sandbox upgrade receives the approved target domains', async t => {
  const install = t.mock.fn();
  const { jobs, status, saveProfile } = fixture(t, {
    before: 'sandbox:\n  domains: [installed.example.org]\n',
    after: 'sandbox:\n  domains: [approved.example.org, declined.example.org]\n',
    install,
  });
  saveProfile({ network: { allowDomains: ['installed.example.org', 'owner.example.org'] } });
  jobs.request(name);
  const pending = await status('awaiting_approval');
  jobs.approve(name, pending.opId, { decline: ['domain:declined.example.org'] });
  await status('upgraded');
  assert.equal(install.mock.callCount(), 1);
  assert.deepEqual(install.mock.calls[0].arguments[0].domains,
    ['installed.example.org', 'owner.example.org', 'approved.example.org']);
});

test('sandbox upgrade asks once for a new domain and preserves removed and owner-added grants', async t => {
  const requests = [];
  const oldDomains = ['retired.example.org', 'owner.example.org'];
  const { root, jobs, status, saveProfile } = fixture(t, {
    before: 'sandbox:\n  domains: [retired.example.org]\n',
    after: 'sandbox:\n  domains: [new.example.org]\n',
    notify: async preview => { requests.push(preview.approval.items.map(item => item.id)); },
    transaction: {
      stopService: async () => {},
      drain: async () => {},
      reload: async () => ({ status: 200, ok: true }),
      reconcile: async () => ({ success: true }),
    },
  });
  saveProfile({ network: { allowDomains: oldDomains } });
  jobs.request(name, { automatic: true });
  const { opId, approval } = await status('awaiting_approval');
  assert.deepEqual(approval.items.map(item => item.id), ['domain:new.example.org']);
  jobs.approve(name, opId);
  await status('upgraded');
  assert.deepEqual(requests, [['domain:new.example.org']]);
  assert.deepEqual(readComponentProfile(root, name).network.allowDomains, [...oldDomains, 'new.example.org']);
});

test('each permission kind can be declined while other grants of the same kind are applied', async t => {
  const { jobs, status, effects } = fixture(t, { after: twoDashboardGrants +
    '  env: [KEEP_ENV, DROP_ENV]\n  domains: [keep.example.org, drop.example.org]\n' +
    '  public_web:\n    routes: [/keep, /drop]\n' });
  jobs.request(name);
  const { opId } = await status('awaiting_approval');
  const decline = ['env:DROP_ENV', 'domain:drop.example.org', 'route:/drop', ...declineSchedule];
  jobs.approve(name, opId, { decline });
  const { approval } = await status('upgraded');
  assert.deepEqual(approval.declined, decline);
  assert.deepEqual(effects.targetProfile.env.allowNames, ['KEEP_ENV']);
  assert.deepEqual(effects.targetProfile.network.allowDomains, ['keep.example.org']);
  assert.deepEqual(effects.targetProfile.publicWeb, { enabled: true, routes: ['/keep'] });
  assert.deepEqual(effects.targetProfile.dashboardApi, [{ action: 'groups.counts' }]);
});

for (const [outcome, execute] of [
  ['the receipt is not queued', async () => ({ stdout: JSON.stringify({ ok: true, action: 'auth_rejected' }) })],
  ['the receipt is unreadable', async () => ({ stdout: 'invalid receipt' })],
  ['the receiver fails', async () => { throw new Error('Receiver exited unsuccessfully'); }],
]) {
  test('upgrade approval falls back to a localized owner notice when ' + outcome, async t => {
    const notifyOwner = t.mock.fn();
    await notifyComponentUpgradeApproval(approvalPreview, { execute, notifyOwner });
    assert.equal(notifyOwner.mock.callCount(), 1);
    const [message] = notifyOwner.mock.calls[0].arguments;
    assert.match(message, /^channel\b.*1\.0\.0 → 1\.0\.1.*额外权限/m);
    assert.match(message, /^channel\b.*1\.0\.0 → 1\.0\.1.*additional permissions/m);
    assert.doesNotMatch(message, /沙箱|sandbox|upgrade-operation|[a-f0-9]{64}|[{}]/i);
  });
}

test('gate one blocks a staged artifact that drifted before approval', async t => {
  const { jobs, status, effects, root } = fixture(t, { after: hook });
  jobs.request(name, { automatic: true });
  const { opId } = await status('awaiting_approval');
  fs.appendFileSync(path.join(root, '.zylos/staging', name + '-' + opId, 'SKILL.md'), 'changed');
  jobs.approve(name, opId);
  assert.equal((await status('failed')).failure, 'UPGRADE_DIGEST_CHANGED');
  assert.equal(effects.installs, 0);
});

test('an expired owner approval cannot start npm install', async t => {
  let time = 0;
  const { jobs, status, effects } = fixture(t, { after: hook, now: () => time });
  jobs.request(name, { automatic: true });
  const { opId, expiresAt } = await status('awaiting_approval');
  time = expiresAt;
  assert.throws(() => jobs.approve(name, opId), { status: 409 });
  assert.equal(jobs.status(name).phase, 'expired');
  assert.equal(effects.installs, 0);
});

test('an approved upgrade starts a newly declared service on a component that had none', async t => {
  const events = [];
  const { jobs, status } = fixture(t, {
    after: 'lifecycle:\n  service:\n    name: zylos-channel\n    entry: upgrade.js\n',
    transaction: {
      findService: async () => null,
      stopService: async (_root, previous) => assert.equal(previous, null),
      drain: async () => {},
      spawnRun: (_root, transaction, _id, entry) => {
        assert.equal(transaction.phase, 'probing');
        assert.equal(entry, 'upgrade.js');
        return {};
      },
      probe: async () => { events.push('probed'); },
      startService: async (_root, service) => { events.push(service); },
    },
  });
  jobs.request(name, { automatic: true });
  const { opId } = await status('awaiting_approval');
  jobs.approve(name, opId);
  await status('upgraded');
  assert.deepEqual(events, ['probed', 'zylos-channel']);
});

test('a switch at commit defers upgrade notices and staging cleanup', async t => {
  const notices = [], logs = [];
  const { root, jobs, status } = fixture(t, {
    beforeCommit: () => begin(root, name, {
      kind: 'switch', opId: 'switch-active', initiator: 'cli', phase: 'preparing', request: {},
    }),
    transaction: {
      stopService: async () => {},
      drain: async () => {},
      reload: async () => ({ status: 200, ok: true }),
      reconcile: async () => ({ success: true }),
      alert: () => {},
    },
    notifyFailure: info => notices.push(info),
    log: message => logs.push(message),
  });

  const { opId } = jobs.request(name, { automatic: true });
  assert.equal((await status('failed')).failure, 'operation_in_progress');
  assert.equal(fs.existsSync(path.join(root, '.zylos/staging', name + '-' + opId)), true);
  assert.deepEqual({ notices, logs }, {
    notices: [],
    logs: ['Component upgrade deferred for ' + name + ' (operation_in_progress)'],
  });
});

test('a failed download is visible in status without sending notices', async t => {
  let calls = 0;
  const { jobs, status } = fixture(t, {
    prepare: async () => ({ failure: 'DOWNLOAD_FAILED' }),
    notifyFailure: () => calls++,
  });
  jobs.request(name, { automatic: true });
  assert.equal((await status('failed')).failure, 'DOWNLOAD_FAILED');
  assert.equal(calls, 0);
});

for (const scenario of ['restored', 'hook failed', 'recovery pending']) {
  test('probe failure notifications when ' + scenario, async t => {
    const failedHook = scenario === 'hook failed';
    const pending = scenario === 'recovery pending';
    const failed = failedHook || pending;
    const alerts = [], owners = [], agents = [], logs = [];
    const { jobs, status } = fixture(t, {
      after: 'lifecycle:\n  hooks:\n    rollback: upgrade.js\n  service:\n    name: zylos-channel\n    entry: upgrade.js\n',
      transaction: {
        findService: async () => null, stopService: async () => {}, drain: async () => {},
        alert: message => alerts.push(message),
        reload: async () => ({ status: pending ? 503 : 200 }),
        spawnRun: (_root, txn) => {
          if (txn.phase === 'rollback' && failedHook) throw new Error('hook failed');
          return { closed: Promise.resolve({ code: 0 }) };
        },
        probe: async () => { throw Object.assign(new Error('private'), { code: 'PROBE_FAILED' }); },
      },
      notifyFailure: info => notifyComponentUpgradeFailure(info, {
        readOpsToTarget: () => true,
        owner: message => owners.push(message),
        execute: async (_node, args) => {
          agents.push(args);
          return { stdout: '{"action":"queued"}' };
        },
        log: line => logs.push(line),
      }),
    });
    jobs.request(name, { automatic: true });
    jobs.approve(name, (await status('awaiting_approval')).opId);
    assert.equal((await status('failed')).failure, pending ? 'COMPONENT_UPGRADE_FAILED' : 'PROBE_FAILED');
    assert.deepEqual(logs, []);
    assert.equal(alerts.length, failed ? 1 : 0);
    if (pending) assert.match(alerts[0], /recovery required/);
    if (failedHook) assert.match(alerts[0], /rollback hook failed/);
    assert.equal(owners.length, failed ? 0 : 1);
    assert.equal(agents.length, 1);
    assert.ok(agents[0].includes('--no-reply'));
    const text = agents[0].at(-1);
    assert.match(text, /channel.*1\.0\.0.*1\.0\.1.*PROBE_FAILED/);
    assert.doesNotMatch(text, /private/);
    assert.match(text, /Do not repeat this notice to the owner unless asked/);
    assert.match(text, /zylos sandbox upgrade-status channel/);
    if (failed) {
      assert.match(text, /Rollback failed/);
      assert.match(text, /existing owner alert was triggered/);
      assert.match(text, pending ? /Recovery is pending/ : /hook failed but files were restored/);
      assert.doesNotMatch(text, /Rolled back to/);
    } else {
      assert.match(text, /Rolled back to 1\.0\.0/);
      assert.match(text, /The owner was notified/);
      assert.match(owners[0], /channel.*1\.0\.0.*1\.0\.1.*PROBE_FAILED.*(?:Rolled back to |已回滚到 )1\.0\.0/);
      assert.doesNotMatch(owners[0], /upgrade-status/);
    }
  });
}

test('a throwing notifier observes an already finished job and cannot replace the error', async t => {
  const logs = [];
  let observed;
  const { jobs, status } = fixture(t, {
    install() { throw Object.assign(new Error(), { code: 'INSTALL_FAILED' }); },
    notifyFailure() {
      observed = jobs.status(name);
      throw new Error('private');
    },
    log: line => logs.push(line),
  });
  jobs.request(name, { automatic: true });
  assert.deepEqual(await status('failed'), observed);
  assert.equal(observed.failure, 'INSTALL_FAILED');
  assert.match(logs.at(-1), /notification failed for channel/);
});

test('delivery failures are logged independently without exposing receiver errors', async () => {
  const logs = [];
  let prompt;
  await notifyComponentUpgradeFailure({ name, code: 'FAILED' }, {
    owner() { throw new Error('private'); },
    execute: async (_node, args) => {
      prompt = args.at(-1);
      return { stdout: '{"action":"rejected"}' };
    },
    log: line => logs.push(line),
  });
  assert.equal(logs.length, 2);
  assert.doesNotMatch(logs.join(), /private/);
  assert.match(prompt, /Owner notification failed\.\nTell the owner about this failure\./);
});

test('an upgrade failure with unconfirmed owner delivery suppresses a second notice', async () => {
  const logs = [];
  let prompt;
  await notifyComponentUpgradeFailure({ name, code: 'FAILED' }, {
    owner() { throw Object.assign(new Error('Timed out'), { code: 'OWNER_NOTICE_SEND_UNKNOWN' }); },
    execute: async (_node, args) => {
      prompt = args.at(-1);
      return { stdout: '{"action":"queued"}' };
    },
    log: line => logs.push(line),
  });
  assert.match(prompt, /The existing owner alert was triggered\. Delivery is unconfirmed\.\nDo not repeat this notice to the owner unless asked\./);
  assert.deepEqual(logs, []);
});

test('upgrade and switch failures respect disabled operational alerts', async () => {
  for (const readOpsToTarget of [() => false, () => 'true', () => { throw new Error('config unreadable'); }]) {
    const owner = mock.fn();
    let prompt;
    await notifyComponentUpgradeFailure({ name, code: 'FAILED', rollback: 'failed', ownerAlerted: true }, {
      readOpsToTarget,
      owner,
      execute: async (_node, args) => {
        prompt = args.at(-1);
        return { stdout: '{"action":"queued"}' };
      },
    });
    assert.equal(owner.mock.callCount(), 0);
    assert.match(prompt, /Rollback failed/);
    assert.match(prompt, /Operational notifications are disabled. The owner was not notified/);
    assert.doesNotMatch(prompt, /was triggered|Do not repeat|Tell the owner/i);
  }

  let prompt;
  await notifyComponentUpgradeFailure({ name, code: 'SANDBOX_SWITCH_TASKS_PAUSED', pausedTasks: ['task-1'] }, {
    owner: async () => OPS_NOTICE_OFF,
    execute: async (_node, args) => {
      prompt = args.at(-1);
      return { stdout: '{"action":"queued"}' };
    },
  });
  assert.match(prompt, /Switch to Sandbox failed.*Scheduled tasks may still be paused: task-1/);
  assert.match(prompt, /Operational notifications are disabled. The owner was not notified/);
  assert.match(prompt, /Inspect sandbox state with zylos sandbox status/);
  assert.doesNotMatch(prompt, /Tell the owner|Do not repeat/i);
});

const beforeSend = 'c4:\n  before_send:\n    hook_id: before-send\n    entry: upgrade.js\n    timeout_ms: 1000\n';

const startupScript = 'c4:\n  session_start:\n    hook_id: startup\n    entry: upgrade.js\n    timeout_ms: 1000\n';
const templateNames = ['market-template-1', 'market-template-2', 'market-template-3', 'market-template-4'];
const packagedShards = 'c4:\n  session_start_shards:\n' + templateNames.map((shard, index) =>
  `    - { name: ${shard}, order: ${61 + index}, entry: upgrade.js }\n`).join('');

for (const [description, c4] of [['a SessionStart script', startupScript], ['named shards', packagedShards]]) {
  test('an unchanged declaration for ' + description + ' still requires upgrade approval', async t => {
    const { jobs, status, effects } = fixture(t, { before: c4 });
    jobs.request(name);
    const pending = await status('awaiting_approval');
    assert.deepEqual(pending.approval.reasons, ['script_hooks']);
    assert.equal(effects.installs, 0);
  });
}

for (const phase of ['upgraded', 'restart_pending', 'failed']) {
  test('sandboxed component upgrade synchronizes shards once after ' + phase, async t => {
    const effects = [];
    const f = fixture(t, {
      before: packagedShards,
      commitOutcome({ stagingDir, recovery }) {
        if (phase === 'failed') {
          recovery.rollback = 'succeeded';
          effects.push('restored');
          throw new Error('fixture rollback');
        }
        fs.cpSync(stagingDir, f.live, { recursive: true });
        effects.push('committed');
        return { status: phase };
      },
      syncRuntimeHooks({ zylosDir }) {
        assert.equal(zylosDir, f.root);
        assert.deepEqual(effects, [phase === 'failed' ? 'restored' : 'committed']);
        assert.deepEqual(fs.readdirSync(legacyDir).sort(), phase === 'failed'
          ? ['other.json', 'replaced.json', 'unreplaced.json']
          : ['other.json', 'unreplaced.json']);
        effects.push('sync');
        if (phase === 'upgraded') throw new Error('fixture sync failure');
        return {};
      },
    });
    const legacyDir = path.join(f.root, '.zylos', 'shards.d');
    fs.mkdirSync(legacyDir);
    for (const [file, shard, owner] of [
      ['replaced.json', templateNames[0], name],
      ['other.json', templateNames[0], 'other'],
      ['unreplaced.json', 'still-legacy', name],
    ]) {
      fs.writeFileSync(path.join(legacyDir, file), JSON.stringify({
        name: shard, order: 65, emitter: `skills/${owner}/upgrade.js`,
      }));
    }
    const shards = () => loadComponentShardDeclarations({ zylosDir: f.root }).declarations
      .filter(declaration => declaration.hook)
      .map(declaration => componentShardHook(declaration, f.root));
    const env = { ZYLOS_SESSION_GROUP: 'origin' };
    const run = t.mock.fn(async () => ({ exitCode: 0, stdout: '{"version":1,"text":"Template"}' }));
    const before = shards();
    assert.deepEqual(before.map(declaration => declaration.shard.name), templateNames);
    await assert.rejects(emitComponentHook(f.root, before[0], {}, {
      env: { ZYLOS_SESSION_GROUP: 'channel:room' }, run,
    }), { code: 'HOOK_APPROVAL_REQUIRED' });
    assert.equal(run.mock.callCount(), 0);
    const digests = before.map(declaration => {
      const { digest } = describeComponentHook(declaration);
      approveComponentHook(f.root, declaration, digest, 'all');
      return digest;
    });
    for (const declaration of before) assert.equal(await emitComponentHook(f.root, declaration, {}, { env, run }), 'Template');
    f.jobs.request(name);
    f.jobs.approve(name, (await f.status('awaiting_approval')).opId);
    const result = await f.status(phase);
    assert.deepEqual(effects, [phase === 'failed' ? 'restored' : 'committed', 'sync']);
    assert.equal(result.sessionShardsSync.success, phase !== 'upgraded');
    if (phase === 'failed') {
      assert.equal(result.hookApprovals, undefined);
      assert.deepEqual(shards().map(declaration => describeComponentHook(declaration).digest), digests);
    } else {
      assert.deepEqual(result.hookApprovals.renewed, templateNames.map(shard => 'session_start:' + shard));
      assert.deepEqual(result.hookApprovals.needApproval, ['session_start:still-legacy']);
      assert.match(result.hookApprovals.message, /hook approvals: renewed session_start:market-template-1/);
      assert.notDeepEqual(shards().map(declaration => describeComponentHook(declaration).digest), digests);
    }
    if (phase === 'upgraded') assert.match(result.sessionShardsSync.message, /session shards sync: failed \(fixture sync failure\)/);
    for (const declaration of shards()) assert.equal(await emitComponentHook(f.root, declaration, {}, { env, run }), 'Template');
  });
}

for (const [description, before, after, reasons] of [
  ['unchanged', beforeSend, beforeSend, ['script_hooks']],
  ['added', '', beforeSend, ['declarations_changed', 'script_hooks']],
  ['changed', beforeSend, beforeSend.replace('1000', '2000'), ['declarations_changed', 'script_hooks']],
  ['removed', beforeSend, '', ['declarations_changed']],
]) {
  test('owner approval precedes npm install when a BeforeSend hook is ' + description, async t => {
    const { jobs, status, effects } = fixture(t, { before, after });
    jobs.request(name, { automatic: true });
    const pending = await status('awaiting_approval');
    assert.deepEqual(pending.approval.reasons, reasons);
    assert.equal(effects.installs, 0);
  });
}

test('sandbox upgrade rejects a new provider declaration before installation or profile mutation', async t => {
  const f = fixture(t, { after: 'provides:\n  protocol: 1\n  target: localhost:3110\n  capabilities: [stt]\n' });
  const profile = path.join(f.root, 'sandbox/profiles/components/channel.json');
  const registry = path.join(f.root, '.zylos/providers.json');
  const before = fs.readFileSync(profile, 'utf8');
  f.jobs.request(name, { automatic: true });
  const result = await f.status('failed');
  assert.equal(result.failure, 'PROVIDER_HOST_REQUIRED');
  assert.match(result.message, /Install without --sandbox/);
  assert.equal(f.effects.installs, 0);
  assert.equal(f.effects.commits, 0);
  assert.equal(fs.readFileSync(profile, 'utf8'), before);
  assert.equal(fs.existsSync(registry), false);
});

test('a Sandbox upgrade refuses incompatible Core before npm and cleans staging', async t => {
  const incompatible = fixture(t, { after: 'engines: { zylos: ">=999.0.0" }\n' });
  incompatible.jobs.request(name);
  const status = await incompatible.status('failed');
  assert.equal(status.failure, 'CORE_VERSION_TOO_OLD');
  assert.equal(status.required, '999.0.0');
  assert.match(status.current, /^\d+\.\d+\.\d+/);
  assert.deepEqual(incompatible.effects, { installs: 0, commits: 0 });
  assert.deepEqual(fs.readdirSync(path.join(incompatible.root, '.zylos/staging')), []);
  assert.match(fs.readFileSync(path.join(incompatible.live, 'SKILL.md'), 'utf8'), /version: 1\.0\.0/);

  const compatible = fixture(t, { after: 'engines: { zylos: ">=0.0.1" }\n' });
  compatible.jobs.request(name);
  await compatible.status('upgraded');
  assert.equal(compatible.effects.installs, 1);
  assert.equal(compatible.effects.commits, 1);
});

test('sandbox upgrade rejects malformed staged frontmatter before installing or committing', async t => {
  const { jobs, status, effects, live } = fixture(t, { after: 'description: [\n' });
  jobs.request(name);
  const rejected = await status('failed');
  assert.equal(rejected.failure, 'SANDBOX_SOURCE_INVALID');
  assert.deepEqual(effects, { installs: 0, commits: 0 });
  assert.match(fs.readFileSync(path.join(live, 'SKILL.md'), 'utf8'), /version: 1.0.0/);
});
