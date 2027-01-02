import { upgradeRestartState } from '../../../test/helpers/upgrade-restart-state.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { OWNER_NOTICE_SEND_UNKNOWN } from '../../../skills/comm-bridge/scripts/c4-owner-alert.js';
import { notifyComponentUpgradeFailure } from '../upgrade-failure.js';
import { sandboxCommand } from '../../commands/sandbox.js';
import { defaultProfile, inferQuotaStatus } from '../../../skills/dashboard/public/js/wb/sandbox-profile.js';
import { readComponentProfile, sandboxInstallEligibility } from '../sandbox/profile.js';
import { begin, read, readRecord } from '../sandbox/component-operation.js';
import { runComponentOperationWorker } from '../sandbox/component-operation-worker.js';
import { hashComponentSourceTree } from '../sandbox/staging.js';
import { executeSandboxSwitch, previewSandboxSwitch } from '../sandbox/switch-to-sandbox.js';
import { commitComponentUpgrade, findService, recoverComponentUpgrades } from '../sandbox/upgrade-transaction.js';

const name = 'demo';
const service = 'zylos-demo';
const domain = 'domain:api.example.com';
const provider = 'provides:\n  protocol: 1\n  target: 127.0.0.1:4600\n  capabilities: [stt]\n';

test('service switches remain eligible without a sandbox declaration or with system packages', t => {
  for (const input of [{ sandbox: '' }, { sandbox: 'sandbox:\n  system_packages: []\n' }]) {
    const f = fixture(t, input);
    const plan = previewSandboxSwitch(f.root, name, { probeSupport: false, bindSource: false });
    assert.equal(plan.eligible, true);
    if (!input.sandbox) assert.equal(plan.notice, 'NO_SANDBOX_SECTION');
    else assert.deepEqual(plan.systemPackages, { apt: [], pip: [] });
  }
});

function fixture(t, { sandbox = 'sandbox:\n  domains: [api.example.com]\n  dashboard_api: [groups.counts, memory.read]\n', lifecycle = 'lifecycle:\n  service:\n    entry: main.js\n', provides = '', apps = [service], running = true } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zy-switch-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const live = path.join(root, '.claude/skills', name);
  const data = path.join(root, 'components', name);
  const file = path.join(root, 'sandbox/profiles/components', name + '.json');
  const registry = path.join(root, '.zylos/components.json');
  const oldDependencies = path.join(live, 'node_modules/marker');
  for (const dir of [data, path.dirname(oldDependencies), path.dirname(registry), path.join(root, 'pm2')]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  fs.chmodSync(live, 0o755);
  fs.writeFileSync(path.join(live, 'SKILL.md'), [
    '---\nname: demo\nversion: 1.0.0\n', provides,
    lifecycle, sandbox, '---\n',
  ].join(''));
  fs.writeFileSync(path.join(live, 'main.js'), '', { mode: 0o751 });
  fs.symlinkSync('main.js', path.join(live, 'entry.js'));
  fs.writeFileSync(oldDependencies, 'Host');
  fs.writeFileSync(path.join(data, 'data'), 'original');
  fs.writeFileSync(registry, JSON.stringify({ demo: { version: '1.0.0' } }));
  fs.writeFileSync(path.join(root, 'pm2/ecosystem.config.cjs'), 'module.exports = ' + JSON.stringify({
    apps: apps.map(name => ({ name, env: { ZYLOS_COMPONENT: 'demo' } })),
  }));
  const seed = (profile = defaultProfile(name)) => {
    for (const suffix of ['sandbox', 'sandbox/profiles', 'sandbox/profiles/components']) {
      fs.mkdirSync(path.join(root, suffix), { recursive: true, mode: 0o700 });
    }
    fs.writeFileSync(file, JSON.stringify(profile), { mode: 0o600 });
  };
  const events = [];
  const aborted = [];
  const host = { name: service, pid: running ? 25 : 0, pm2_env: { status: running ? 'online' : 'stopped', ZYLOS_COMPONENT: name } };
  const deps = {
    findService: (root, service, name, _unused, options) => findService(root, service, name,
      async () => ({ stdout: JSON.stringify([host]) }), options),
    stopService: async () => { events.push('stop'); },
    deleteHostService: async () => { events.push('delete Host'); },
    startService: async () => { events.push('start Sandbox'); },
    startHostService: async () => {
      assert.equal(readComponentProfile(root, name).enabled, false);
      events.push('start Host');
    },
    spawnRun: () => ({}),
    probe: async () => { events.push('probe'); },
    drain: async () => {},
    reconcile: async () => {},
    reload: async () => ({ status: 200 }),
    alert: () => {},
    notifyFailure: async notice => { aborted.push(notice); },
  };
  const options = {
    preview: (root, name, args) => previewSandboxSwitch(root, name, {
      ...args, eligibility: manifest => sandboxInstallEligibility(manifest, { probeSupport: false }),
    }),
    acquireGateway: async () => () => {},
    ensureGateway: async () => {},
    stopGateway: async () => {},
    install: async ({ staging, domains }) => {
      events.push('install');
      assert.ok(domains.includes('existing.example.com'));
      const dir = path.join(root, '.zylos/staging', staging, 'node_modules');
      assert.equal(fs.existsSync(dir), false);
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, 'marker'), 'Sandbox');
    },
    commit: (root, name, input) => commitComponentUpgrade(root, name, input, deps),
  };
  const preview = (declines = []) => options.preview(root, name, { declines });
  const execute = (digest, declines) => executeSandboxSwitch(root, name, digest, declines, options);
  return { root, live, file, data, registry, oldDependencies, seed, preview, execute, deps, options, events, aborted };
}

test('ineligible Host installations cannot be previewed or approved through the CLI', async t => {
  for (const [input, reason] of [
    [{ lifecycle: '' }, 'NOT_A_SERVICE'],
    [{ apps: [service, 'zylos-worker'] }, 'HOST_SERVICES_MISMATCH'],
    [{ provides: provider }, 'PROVIDER_HOST_REQUIRED'],
  ]) {
    const f = fixture(t, input);
    const before = hashComponentSourceTree(f.live, { includeDependencies: true });
    const log = t.mock.method(console, 'log', () => {});
    const status = process.exitCode;
    try {
      for (const flags of [[], ['--approve', 'unrelated']]) {
        await sandboxCommand(['enable', name, ...flags], { root: f.root, previewSwitch: f.options.preview,
          executeSwitch: (_root, _name, approval, decline) => f.execute(approval, decline) });
        assert.equal(JSON.parse(log.mock.calls.at(-1).arguments[0]).error, reason);
        assert.equal(process.exitCode, 1);
        assert.equal(read(f.root, name), null);
      }
    } finally {
      process.exitCode = status;
      log.mock.restore();
    }
    assert.equal(fs.existsSync(f.file), false);
    assert.equal(hashComponentSourceTree(f.live, { includeDependencies: true }), before);
    assert.deepEqual(f.events, []);
  }
});

test('a Host provider cannot switch through preview, execution or a claimed Dashboard operation', async t => {
  const f = fixture(t, { provides: provider });
  f.seed();
  const profile = fs.readFileSync(f.file, 'utf8');
  const registry = fs.readFileSync(f.registry, 'utf8');
  const source = hashComponentSourceTree(f.live, { includeDependencies: true });
  const rejected = { code: 'PROVIDER_HOST_REQUIRED', rollback: 'none' };
  assert.deepEqual(f.preview(), { eligible: false, reason: rejected.code, items: [] });
  await assert.rejects(f.execute('stale-approval'), rejected);
  assert.equal(read(f.root, name), null);

  const opId = 'switch-provider';
  begin(f.root, name, { kind: 'switch', opId, initiator: 'dashboard', phase: 'pending',
    request: { approval: 'stale-approval', decline: [] } });
  await assert.rejects(runComponentOperationWorker(f.root, name, opId, {
    execute: (root, component, approval, decline, options) =>
      executeSandboxSwitch(root, component, approval, decline, { ...f.options, ...options }),
  }), rejected);
  assert.equal(read(f.root, name).failure, rejected.code);
  assert.equal(read(f.root, name).status, 'failed');
  assert.equal(fs.readFileSync(f.file, 'utf8'), profile);
  assert.equal(fs.readFileSync(f.registry, 'utf8'), registry);
  assert.equal(hashComponentSourceTree(f.live, { includeDependencies: true }), source);
  assert.deepEqual(f.events, []);
});

test('preview lists only additional Sandbox permissions and binds the selection', t => {
  const f = fixture(t);
  assert.equal(f.preview().currentProfileHash, null);
  const profile = defaultProfile(name);
  profile.dashboardApi.push({ action: 'groups.counts' });
  f.seed(profile);
  const initial = f.preview();
  assert.deepEqual(initial.items.map(({ id }) => id), [domain, 'dashboard:memory.read']);
  assert.equal(initial.items[1].sensitive, true);
  assert.equal(Object.hasOwn(initial.items[0], 'enforced'), false);
  assert.notEqual(initial.approvalDigest, f.preview([domain]).approvalDigest);
});

test('switch preview enables persistent HOME for a manifest opt-in or an existing owner setting', t => {
  for (const [declared, alreadyEnabled, expected] of [
    [true, false, true],
    [false, false, false],
    [false, true, true],
  ]) {
    const f = fixture(t, { sandbox: declared ? 'sandbox:\n  persistent_home: true\n' : 'sandbox:\n' });
    const profile = defaultProfile(name);
    profile.mount.persistentHome = alreadyEnabled;
    f.seed(profile);
    assert.equal(f.preview().targetProfile.mount.persistentHome, expected);
  }
});

test('approval stages fresh dependencies, retains existing grants and keeps the Host service run state', async t => {
  for (const running of [true, false]) {
    const f = fixture(t, { running });
    const profile = defaultProfile(name);
    profile.network.allowDomains.push('existing.example.com');
    profile.autoUpgrade = true;
    f.seed(profile);
    const before = hashComponentSourceTree(f.live);
    const registration = fs.readFileSync(f.registry, 'utf8');
    const declines = [domain];
    const result = await f.execute(f.preview(declines).approvalDigest, declines);
    const saved = readComponentProfile(f.root, name);
    assert.equal(result.status, 'switched');
    assert.equal(saved.enabled, true);
    assert.equal(saved.mount.persistentHome, false);
    assert.deepEqual(saved.network.allowDomains, ['existing.example.com']);
    assert.equal(saved.dashboardApi.some(({ action }) => action === 'memory.read'), true);
    assert.equal(saved.autoUpgrade, true);
    assert.equal(fs.readFileSync(f.oldDependencies, 'utf8'), 'Sandbox');
    assert.equal(hashComponentSourceTree(f.live), before);
    assert.equal(fs.readFileSync(f.registry, 'utf8'), registration);
    assert.deepEqual(fs.readdirSync(path.join(f.root, '.zylos/staging')), []);
    assert.deepEqual(f.events, ['install', 'stop', 'probe', 'delete Host', ...(running ? ['start Sandbox'] : [])]);
  }
});

test('switching to Sandbox preserves owner control of inference quotas', async t => {
  const sandbox = `sandbox:
  dashboard_api:
    - action: infer.use
      quota: { rpm: 60, concurrency: 4 }
`;
  const approvedQuota = { rpm: 45, concurrency: 3 };
  const item = 'dashboard:infer.use';
  const scenarios = [
    { label: 'accept inference at the default quota', declines: [], expected: [{ action: 'infer.use' }],
      effective: { rpm: 30, concurrency: 2 }, source: 'default' },
    { label: 'decline inference', declines: [item], expected: [] },
    { label: 'retain the quota the owner already approved on Host', declines: [], approved: approvedQuota,
      expected: [{ action: 'infer.use', quota: approvedQuota }], effective: approvedQuota, source: 'approved' },
  ];
  for (const { label, declines, expected, effective, source, approved } of scenarios) {
    await t.test(label, async t => {
      const f = fixture(t, { sandbox });
      const host = defaultProfile(name);
      host.network.allowDomains.push('existing.example.com');
      if (approved) host.dashboardApi.push({ action: 'infer.use', quota: approved });
      f.seed(host);

      const { approvalDigest, items } = f.preview(declines);
      assert.equal(items.some(({ id }) => id === item), !approved);
      const result = await f.execute(approvalDigest, declines);
      assert.equal(result.status, 'switched');
      const saved = readComponentProfile(f.root, name);
      assert.equal(saved.enabled, true);
      assert.deepEqual(saved.dashboardApi.filter(({ action }) => action === 'infer.use'), expected);
      if (effective) {
        assert.deepEqual(inferQuotaStatus(saved.dashboardApi, []), { effective, source, requested: null });
      }
    });
  }
});

test('approval rejects changes to previous profile and selected items without installing', async t => {
  for (const change of ['profile', 'persistentHome', 'decline']) {
    const f = fixture(t);
    const profile = defaultProfile(name);
    f.seed(profile);
    const { approvalDigest, targetProfileHash } = f.preview();
    if (change === 'profile') f.seed({ ...profile, autoUpgrade: true });
    if (change === 'persistentHome') {
      f.seed({ ...profile, mount: { ...profile.mount, persistentHome: true } });
      // Switching carries the enabled HOME setting into the target profile.
      assert.notEqual(f.preview().targetProfileHash, targetProfileHash);
    }
    const saved = fs.readFileSync(f.file, 'utf8');
    const source = hashComponentSourceTree(f.live, { includeDependencies: true });
    await assert.rejects(f.execute(approvalDigest, change === 'decline' ? [domain] : []),
      { code: 'approval_mismatch', rollback: 'none' });
    assert.equal(fs.readFileSync(f.file, 'utf8'), saved);
    assert.equal(hashComponentSourceTree(f.live, { includeDependencies: true }), source);
    assert.deepEqual(f.events, []);
    assert.equal(read(f.root, name), null);
  }
});

test('source changes after preview retain approval and switch the current code', async t => {
  const f = fixture(t);
  const profile = defaultProfile(name);
  profile.network.allowDomains.push('existing.example.com');
  f.seed(profile);
  const initial = f.preview();
  fs.writeFileSync(path.join(f.live, 'main.js'), '// changed\n');
  const updated = f.preview();
  assert.equal(updated.approvalDigest, initial.approvalDigest);
  assert.notEqual(updated.sourceTreeSha256, initial.sourceTreeSha256);
  const result = await f.execute(initial.approvalDigest);
  assert.equal(result.status, 'switched');
  assert.equal(readComponentProfile(f.root, name).enabled, true);
  assert.equal(hashComponentSourceTree(f.live), updated.sourceTreeSha256);
  assert.equal(fs.readFileSync(f.oldDependencies, 'utf8'), 'Sandbox');
  assert.deepEqual(f.events, ['install', 'stop', 'probe', 'delete Host', 'start Sandbox']);
});

test('source changes during staging reject the switch before touching Host', async t => {
  const f = fixture(t);
  const initial = f.preview();
  const registration = fs.readFileSync(f.registry, 'utf8');
  const ecosystem = fs.readFileSync(path.join(f.root, 'pm2/ecosystem.config.cjs'), 'utf8');
  const main = path.join(f.live, 'main.js');
  let changedSource;
  f.options.install = async () => {
    fs.writeFileSync(main, '// concurrent change\n');
    changedSource = hashComponentSourceTree(f.live, { includeDependencies: true });
  };
  await assert.rejects(f.execute(initial.approvalDigest), { code: 'approval_mismatch', rollback: 'none' });
  assert.equal(fs.existsSync(f.file), false);
  assert.equal(hashComponentSourceTree(f.live, { includeDependencies: true }), changedSource);
  assert.equal(fs.readFileSync(main, 'utf8'), '// concurrent change\n');
  assert.equal(fs.readFileSync(f.oldDependencies, 'utf8'), 'Host');
  assert.equal(fs.readFileSync(path.join(f.data, 'data'), 'utf8'), 'original');
  assert.equal(fs.readFileSync(f.registry, 'utf8'), registration);
  assert.equal(fs.readFileSync(path.join(f.root, 'pm2/ecosystem.config.cjs'), 'utf8'), ecosystem);
  assert.deepEqual(fs.readdirSync(path.join(f.root, '.zylos/staging')), []);
  assert.deepEqual(f.events, []);
});

test('a dependency install failure leaves Host running and creates no profile', async t => {
  const f = fixture(t);
  const source = hashComponentSourceTree(f.live, { includeDependencies: true });
  f.options.install = async () => {
    throw Object.assign(new Error('Dependency install failure'), { code: 'INSTALL_FAILED' });
  };
  await assert.rejects(f.execute(f.preview().approvalDigest), { rollback: 'none' });
  assert.equal(fs.existsSync(f.file), false);
  assert.equal(hashComponentSourceTree(f.live, { includeDependencies: true }), source);
  assert.deepEqual(f.events, []);
  const operation = read(f.root, name);
  assert.equal(operation.status, 'failed');
  assert.equal(operation.failure, 'INSTALL_FAILED');
  assert.equal(operation.rollback, 'none');
});

test('a failed Sandbox trial restores Host dependencies, data, profile and service', async t => {
  const f = fixture(t);
  f.seed();
  const oldProfile = fs.readFileSync(f.file, 'utf8');
  f.options.install = async () => {};
  f.deps.probe = async () => {
    fs.writeFileSync(path.join(f.data, 'data'), 'changed');
    throw new Error('Trial failed');
  };
  await assert.rejects(f.execute(f.preview().approvalDigest), { rollback: 'succeeded' });
  assert.equal(fs.readFileSync(f.file, 'utf8'), oldProfile);
  assert.equal(fs.readFileSync(f.oldDependencies, 'utf8'), 'Host');
  assert.equal(fs.readFileSync(path.join(f.data, 'data'), 'utf8'), 'original');
  assert.equal(f.events.at(-1), 'start Host');
  assert.equal(read(f.root, name).rollback, 'succeeded');
});

async function interruptedSwitch(t, prepare = () => {}) {
  const f = fixture(t);
  f.options.install = async () => {};
  let interrupted = false;
  f.deps.probe = async () => {
    interrupted = true;
    throw new Error('Trial interrupted');
  };
  f.deps.drain = async () => {
    if (interrupted) throw new Error('Coordinator interrupted');
  };
  prepare(f);
  await assert.rejects(f.execute(f.preview().approvalDigest), { rollback: 'failed' });
  const marker = path.join(f.root, 'sandbox/upgrades/demo.json');
  const record = JSON.parse(fs.readFileSync(marker, 'utf8'));
  assert.equal(record.kind, 'switch');
  assert.equal(readRecord(f.root, name).rollback, 'failed');
  fs.writeFileSync(marker, JSON.stringify({ ...record, bootId: 'previous-boot' }));
  interrupted = false;
  return { ...f, marker, receipt: path.join(f.root, 'sandbox/upgrades/demo.restart') };
}

test('interrupted switch recovery restores Host and sends the switch notice', async t => {
  const f = await interruptedSwitch(t);
  await recoverComponentUpgrades(f.root, f.deps);
  assert.equal(readComponentProfile(f.root, name).enabled, false);
  assert.equal(fs.readFileSync(f.oldDependencies, 'utf8'), 'Host');
  assert.equal(f.events.at(-1), 'start Host');
  assert.equal(f.aborted.length, 1);
  assert.equal(f.aborted[0].name, name);
  assert.equal(f.aborted[0].code, 'SANDBOX_SWITCH_INTERRUPTED');
  assert.equal(fs.existsSync(f.marker), false);
  const operation = read(f.root, name);
  assert.equal(operation.status, 'failed');
  assert.equal(operation.failure, 'SANDBOX_SWITCH_INTERRUPTED');
  assert.equal(operation.rollback, 'succeeded');
  assert.ok(operation.finishedAt);
});

test('uncertain owner delivery acknowledges the switch receipt without resending', async t => {
  const f = await interruptedSwitch(t);
  let attempts = 0;
  const prompts = [];
  f.deps.notifyFailure = notice => notifyComponentUpgradeFailure(notice, {
    owner: async () => {
      attempts += 1;
      throw Object.assign(new Error('Delivery timed out'), { code: OWNER_NOTICE_SEND_UNKNOWN });
    },
    execute: async (_file, args) => {
      prompts.push(args.at(-1));
      return { stdout: '{"action":"queued"}' };
    },
  });
  await recoverComponentUpgrades(f.root, f.deps);
  assert.equal(fs.existsSync(f.receipt), false);
  await recoverComponentUpgrades(f.root, f.deps);
  assert.equal(attempts, 1);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /Operational alert delivery is unconfirmed\. Do not resend it\./);
});

test('failed owner delivery queues the switch notice for the agent and clears the receipt', async t => {
  const f = await interruptedSwitch(t);
  const prompts = [];
  f.deps.notifyFailure = notice => notifyComponentUpgradeFailure(notice, {
    owner: async () => false,
    execute: async (_file, args) => {
      prompts.push(args.at(-1));
      return { stdout: '{"action":"queued"}' };
    },
    log: () => {},
  });
  await recoverComponentUpgrades(f.root, f.deps);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /Switch to Sandbox.*Host mode/);
  assert.match(prompts[0], /The operational alert could not be delivered\. Do not resend it\./);
  assert.match(prompts[0], /zylos sandbox status/);
  assert.equal(fs.existsSync(f.receipt), false);
});

test('recovery leaves a record belonging to another operation unchanged', async t => {
  const f = await interruptedSwitch(t);
  const file = path.join(f.root, 'sandbox/operations/demo.json');
  const unrelated = { ...readRecord(f.root, name), opId: 'switch-other' };
  fs.writeFileSync(file, JSON.stringify(unrelated));
  await recoverComponentUpgrades(f.root, f.deps);
  assert.equal(fs.existsSync(f.marker), false);
  assert.deepEqual(readRecord(f.root, name), unrelated);
});

test('the CLI preserves switch output while recording progress and restart status', async t => {
  for (const status of ['switched', 'restart_pending']) {
    const f = fixture(t);
    const phases = [];
    f.options.acquireGateway = async () => {
      phases.push(read(f.root, name).phase);
      return () => {};
    };
    f.options.install = async () => { phases.push(read(f.root, name).phase); };
    f.deps.probe = async () => { phases.push(read(f.root, name).phase); };
    if (status === 'restart_pending') f.deps.startService = async () => { throw new Error('Restart failed'); };
    const log = t.mock.method(console, 'log', () => {});
    const previous = process.exitCode;
    try {
      await sandboxCommand(['enable', name, '--approve', f.preview().approvalDigest], {
        root: f.root,
        executeSwitch: (_root, _name, approval, decline) => f.execute(approval, decline),
      });
      assert.deepEqual(JSON.parse(log.mock.calls.at(-1).arguments[0]), { component: name, action: 'sandbox_switch', status });
    } finally {
      process.exitCode = previous;
      log.mock.restore();
    }
    const operation = read(f.root, name);
    assert.deepEqual([...phases, operation.phase], ['preparing', 'installing', 'switching', status]);
    assert.equal(operation.status, status);
    assert.equal(operation.initiator, 'cli');
    assert.equal(operation.failure, null);
    assert.equal(operation.rollback, 'none');
    assert.ok(operation.finishedAt);
  }
});

test('the CLI reports a competing operation without replacing its record', async t => {
  const f = fixture(t);
  const existing = begin(f.root, name, {
    kind: 'switch', opId: 'switch-existing', phase: 'pending', initiator: 'dashboard',
    request: { approval: f.preview().approvalDigest, decline: [] },
  });
  const log = t.mock.method(console, 'log', () => {});
  const previous = process.exitCode;
  try {
    await sandboxCommand(['enable', name, '--approve', existing.request.approval], {
      root: f.root, executeSwitch: (_root, _name, approval) => f.execute(approval),
    });
    assert.equal(JSON.parse(log.mock.calls.at(-1).arguments[0]).error, 'operation_in_progress');
    assert.equal(process.exitCode, 1);
  } finally {
    process.exitCode = previous;
    log.mock.restore();
  }
  assert.deepEqual(readRecord(f.root, name), existing);
});

for (const phase of ['install', 'restart']) {
  test(`the CLI reports the ${phase} phase when a Core upgrade blocks a switch`, async t => {
    const f = fixture(t);
    const marker = path.join(f.root, '.zylos/upgrade/active.json');
    let clear;
    if (phase === 'install') {
      fs.mkdirSync(path.dirname(marker), { recursive: true });
      fs.writeFileSync(marker, '{}');
    } else {
      clear = upgradeRestartState(f.root);
    }
    const profile = defaultProfile(name);
    profile.network.allowDomains.push('existing.example.com');
    f.seed(profile);
    const log = t.mock.method(console, 'log', () => {});
    const previous = process.exitCode;
    const enable = () => sandboxCommand(['enable', name, '--approve', f.preview().approvalDigest], {
      root: f.root, executeSwitch: (_root, _name, approval) => f.execute(approval),
    });
    try {
      await enable();
      assert.deepEqual(JSON.parse(log.mock.calls.at(-1).arguments[0]), {
        action: 'sandbox_switch', component: name, error: 'UPGRADE_IN_PROGRESS',
        message: phase === 'install' ? 'Core upgrade is installing. Retry after it finishes.'
          : 'Core upgrade is waiting for 2 session(s) to restart. Retry after it finishes.',
        phase, rollback: 'none', ...(phase === 'restart' && { waiting: 2 }),
      });
      assert.equal(process.exitCode, 1);
      assert.equal(readRecord(f.root, name), null);
      if (clear) {
        clear();
        process.exitCode = previous;
        await enable();
        assert.equal(readRecord(f.root, name)?.phase, 'switched', log.mock.calls.at(-1).arguments[0]);
        assert.equal(process.exitCode, previous);
      }
    } finally {
      process.exitCode = previous;
      log.mock.restore();
    }
  });
}

test('an early worker rejection records its own failure and an expired worker does nothing', async t => {
  const f = fixture(t);
  const input = {
    kind: 'switch', opId: 'switch-existing', phase: 'pending', initiator: 'dashboard',
    request: { approval: 'stale', decline: [] },
  };
  begin(f.root, name, input);
  assert.equal(await executeSandboxSwitch(f.root, name, 'stale', [], { ...f.options, opId: 'switch-expired' }), undefined);
  assert.equal(read(f.root, name).phase, 'pending');
  await assert.rejects(executeSandboxSwitch(f.root, name, 'stale', [],
    { ...f.options, initiator: 'dashboard', opId: input.opId }), { code: 'approval_mismatch' });
  assert.equal(read(f.root, name).opId, input.opId);
  assert.equal(read(f.root, name).phase, 'failed');
  assert.equal(read(f.root, name).failure, 'approval_mismatch');
  assert.deepEqual(f.events, []);
});

test('the CLI leaves the last operation untouched when the component is already sandboxed or upgrading', async t => {
  for (const sandboxed of [true, false]) {
    const f = fixture(t);
    const existing = begin(f.root, name, {
      kind: 'switch', opId: 'switch-existing', phase: 'preparing', initiator: 'cli', request: { approval: '', decline: [] },
    });
    const digest = f.preview().approvalDigest;
    if (sandboxed) {
      f.seed({ ...defaultProfile(name), enabled: true });
    } else {
      fs.mkdirSync(path.join(f.root, 'sandbox/upgrades'));
      fs.writeFileSync(path.join(f.root, 'sandbox/upgrades/demo.json'), '{}');
      fs.writeFileSync(path.join(f.root, 'sandbox/operations/demo.json'), JSON.stringify({ ...existing, phase: 'failed' }));
    }
    const before = readRecord(f.root, name);
    await assert.rejects(f.execute(digest), { code: sandboxed ? 'already_sandboxed' : 'UPGRADE_IN_PROGRESS' });
    assert.deepEqual(readRecord(f.root, name), before);
    assert.deepEqual(f.events, []);
  }
});

test('switch previews and pauses legacy schedules, keeping already paused tasks unchanged', async t => {
  const { withScheduleDatabase } = await import('../component-schedule-tasks.js');
  const f = fixture(t);
  f.seed({ ...defaultProfile(name), network: { ...defaultProfile(name).network, allowDomains: ['existing.example.com'] } });
  withScheduleDatabase(f.root, db => {
    const insert = db.prepare(`INSERT INTO tasks (id,name,prompt,type,command,status,next_run_at,created_at,updated_at)
      VALUES (?,?,'','interval',?,?,1,1,1)`);
    insert.run('one', 'absolute', 'node ' + f.live + '/main.js', 'pending');
    insert.run('two', 'tilde', 'node ~/zylos/.claude/skills/demo/main.js', 'pending');
    insert.run('three', 'variable', 'node "$ZYLOS_DIR/components/demo/data"', 'paused');
    insert.run('five', 'braced', 'node "${ZYLOS_DIR}/.claude/skills/demo/main.js"', 'pending');
    insert.run('six', 'data', 'node ~/zylos/components/demo/data', 'pending');
    insert.run('four', 'other', 'node ~/zylos/.claude/skills/demolition/main.js', 'pending');
  }, { create: true });
  const plan = f.preview();
  assert.deepEqual(plan.legacySchedules.map(task => task.id), ['five', 'one', 'six', 'three', 'two']);
  const log = t.mock.method(console, 'log', () => {});
  await sandboxCommand(['enable', name], { root: f.root, previewSwitch: f.options.preview });
  const reply = JSON.parse(log.mock.calls.at(-1).arguments[0]).reply;
  log.mock.restore();
  assert.match(reply, /Scheduled task to pause: absolute \(one\)/);
  assert.match(reply, /Scheduled task left unchanged: variable \(three\)/);
  const result = await f.execute(plan.approvalDigest, []);
  assert.deepEqual(result.pausedTasks, ['five', 'one', 'six', 'two']);
  withScheduleDatabase(f.root, db => {
    const rows = db.prepare('SELECT id,status,updated_at FROM tasks ORDER BY id').all();
    assert.deepEqual(rows.map(({ id, status }) => [id, status]), [
      ['five', 'paused'], ['four', 'pending'], ['one', 'paused'], ['six', 'paused'], ['three', 'paused'], ['two', 'paused'],
    ]);
    assert.equal(rows.find(row => row.id === 'three').updated_at, 1);
  });
});

test('a legacy task run preserves switch approval but a command edit invalidates it', async t => {
  const { withScheduleDatabase } = await import('../component-schedule-tasks.js');
  for (const editCommand of [false, true]) {
    const f = fixture(t);
    f.seed({ ...defaultProfile(name), network: { ...defaultProfile(name).network, allowDomains: ['existing.example.com'] } });
    const command = 'node ' + f.live + '/main.js';
    withScheduleDatabase(f.root, db => db.prepare(`INSERT INTO tasks
      (id,name,prompt,type,command,next_run_at,created_at,updated_at)
      VALUES ('legacy','legacy','','interval',?,1,1,1)`).run(command), { create: true });
    const approved = f.preview();
    withScheduleDatabase(f.root, db => db.prepare("UPDATE tasks SET status = 'running', updated_at = 2 WHERE id = 'legacy'").run());
    const running = f.preview();
    assert.equal(running.tasksDigest, approved.tasksDigest);
    assert.equal(running.approvalDigest, approved.approvalDigest);

    const install = f.options.install;
    f.options.install = async options => {
      await install(options);
      withScheduleDatabase(f.root, db => db.prepare(
        "UPDATE tasks SET status = 'pending', updated_at = 3, command = ? WHERE id = 'legacy'",
      ).run(editCommand ? command + ' --edited' : command));
    };
    const status = () => withScheduleDatabase(f.root, db =>
      db.prepare("SELECT status FROM tasks WHERE id = 'legacy'").get().status);
    if (editCommand) {
      await assert.rejects(f.execute(approved.approvalDigest, []), { code: 'approval_mismatch' });
      assert.deepEqual(f.events, ['install']);
      assert.equal(status(), 'pending');
    } else {
      const result = await f.execute(approved.approvalDigest, []);
      assert.equal(result.status, 'switched');
      assert.deepEqual(result.pausedTasks, ['legacy']);
      assert.deepEqual(readRecord(f.root, name).pausedTasks.ids, ['legacy']);
      assert.equal(status(), 'paused');
    }
  }
});

test('switch rechecks the scheduler set and in-flight tasks immediately before pausing', async t => {
  const { withScheduleDatabase } = await import('../component-schedule-tasks.js');
  for (const [status, code] of [['pending', 'approval_mismatch'], ['running', 'SCHEDULE_RUNNING']]) {
    const f = fixture(t);
    f.seed({ ...defaultProfile(name), network: { ...defaultProfile(name).network, allowDomains: ['existing.example.com'] } });
    const command = 'node ' + f.live + '/main.js';
    const insert = (id, status) => withScheduleDatabase(f.root, db => {
      db.prepare(`INSERT INTO tasks (id,name,prompt,type,command,status,next_run_at,created_at,updated_at)
        VALUES (?,?,'','interval',?,?,1,1,1)`).run(id, id, command, status);
    }, { create: true });
    insert('reviewed', 'pending');
    const plan = f.preview();
    const baseInstall = f.options.install;
    f.options.install = async options => {
      await baseInstall(options);
      insert('new', status);
    };
    await assert.rejects(f.execute(plan.approvalDigest, []), { code });
    assert.equal(withScheduleDatabase(f.root, db => db.prepare("SELECT status FROM tasks WHERE id='reviewed'").get().status), 'pending');
  }
});

test('failed switch restores tasks before publication or after a confirmed rollback', async t => {
  const { withScheduleDatabase } = await import('../component-schedule-tasks.js');
  for (const [published, rollback] of [[false, 'none'], [true, 'failed'], [true, 'succeeded']]) {
    const f = fixture(t);
    f.options.install = async () => {};
    withScheduleDatabase(f.root, db => db.prepare(`INSERT INTO tasks (id,name,prompt,type,command,next_run_at,created_at,updated_at)
      VALUES('legacy','legacy','','interval',?,1,1,1)`).run('node ' + f.live + '/main.js'), { create: true });
    const status = () => withScheduleDatabase(f.root, db => db.prepare("SELECT status FROM tasks WHERE id='legacy'").get().status);
    f.options.commit = async (root, name, { checkEligibility, recovery }) => {
      const { withComponentAdmission } = await import('../sandbox/admission.js');
      withComponentAdmission(root, name, checkEligibility);
      assert.equal(status(), 'paused');
      if (published) {
        recovery.published = true;
        recovery.rollback = rollback;
      }
      throw new Error('switch interrupted');
    };
    await assert.rejects(f.execute(f.preview().approvalDigest, []), error => {
      assert.equal(error.message, 'switch interrupted');
      assert.deepEqual(error.pausedTasks, rollback === 'failed' ? ['legacy'] : undefined);
      return true;
    });
    assert.equal(status(), rollback === 'failed' ? 'paused' : 'pending');
    if (rollback === 'succeeded') assert.equal(Object.hasOwn(readRecord(f.root, name), 'remainingPausedTasks'), false);
  }
});

test('refuses the switch while a declared schedule owned by the component is running', async t => {
  const { reconcileComponentSchedules, withScheduleDatabase } = await import('../component-schedule-tasks.js');
  const f = fixture(t);
  f.options.install = async () => {};
  reconcileComponentSchedules(f.root, name, [{ id: 'daily', intervalSeconds: 60 }]);
  withScheduleDatabase(f.root, db => {
    db.prepare("UPDATE tasks SET status = 'running' WHERE owner_component = ?").run(name);
  });
  const plan = f.preview();
  assert.deepEqual(plan.legacySchedules, []);
  await assert.rejects(f.execute(plan.approvalDigest, []), { code: 'SCHEDULE_RUNNING' });
  assert.equal(f.events.includes('stop'), false);
});

test('the CLI rejects a reviewed digest when a legacy schedule is added before approval', async t => {
  const { withScheduleDatabase } = await import('../component-schedule-tasks.js');
  const f = fixture(t);
  f.options.install = async () => {};
  const cli = { root: f.root, previewSwitch: f.options.preview, executeSwitch: executeSandboxSwitch };
  cli.executeSwitch = (root, component, approval, declines) =>
    executeSandboxSwitch(root, component, approval, declines, f.options);
  const log = t.mock.method(console, 'log', () => {});
  const previousExitCode = process.exitCode;
  try {
    await sandboxCommand(['enable', name], cli);
    const { approvalDigest } = JSON.parse(log.mock.calls.at(-1).arguments[0]);
    assert.match(approvalDigest, /^[a-f0-9]{64}$/);
    withScheduleDatabase(f.root, db => db.prepare(`INSERT INTO tasks (id,name,prompt,type,command,next_run_at,created_at,updated_at)
      VALUES('legacy','legacy','','interval',?,1,1,1)`).run('node ' + f.live + '/main.js'), { create: true });
    await sandboxCommand(['enable', name, '--approve', approvalDigest], cli);
    assert.equal(process.exitCode, 1);
    assert.equal(JSON.parse(log.mock.calls.at(-1).arguments[0]).error, 'approval_mismatch');
    assert.equal(withScheduleDatabase(f.root, db =>
      db.prepare("SELECT status FROM tasks WHERE id = 'legacy'").get().status), 'pending');
  } finally {
    process.exitCode = previousExitCode;
  }
});

test('interrupted switch recovery resumes only tasks still paused by that switch', async t => {
  const { withScheduleDatabase } = await import('../component-schedule-tasks.js');
  const f = await interruptedSwitch(t, ({ root, live }) => {
    withScheduleDatabase(root, db => {
      const insert = db.prepare(`INSERT INTO tasks (id,name,prompt,type,command,next_run_at,created_at,updated_at)
        VALUES(?,?,'','interval',?,1,1,1)`);
      for (const id of ['original', 'edited']) insert.run(id, id, 'node ' + live + '/main.js');
    }, { create: true });
  });
  const statuses = () => withScheduleDatabase(f.root, db =>
    db.prepare('SELECT status FROM tasks ORDER BY id').all().map(task => task.status));
  assert.deepEqual(statuses(), ['paused', 'paused']);
  const { stamp } = readRecord(f.root, name).pausedTasks;
  withScheduleDatabase(f.root, db => db.prepare("UPDATE tasks SET updated_at = ? WHERE id = 'edited'").run(stamp + 1));
  const startHostService = f.deps.startHostService;
  f.deps.startHostService = async (...args) => {
    assert.equal(read(f.root, name).status, 'failed');
    assert.deepEqual(statuses(), ['paused', 'pending']);
    return startHostService(...args);
  };
  await recoverComponentUpgrades(f.root, f.deps);
  assert.deepEqual(statuses(), ['paused', 'pending']);
  assert.equal(readComponentProfile(f.root, name).enabled, false);
  assert.equal(fs.existsSync(f.receipt), false);
});
