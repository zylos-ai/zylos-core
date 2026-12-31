import { upgradeRestartState } from '../../../test/helpers/upgrade-restart-state.js';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { text } from 'node:stream/consumers';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { detectConfigLockCapability } from '../config-lock.js';
import { begin } from '../sandbox/component-operation.js';
import { requestHostUpgrade } from '../sandbox/host-upgrade-request.js';
import { previewComponentProfile } from '../sandbox/profile.js';

const run = promisify(execFile);
const script = fileURLToPath(new URL('../../../skills/comm-bridge/scripts/upgrade-request.js', import.meta.url));
const worker = new URL('../sandbox/host-upgrade-worker.js', import.meta.url).href;
const upgradeHelper = fileURLToPath(new URL('../../../test/helpers/run-host-upgrade-request.js', import.meta.url));

async function runWorker(root, { revokeDuringDownload = false, upgrade, failSuccessNotice = false, unknownSuccessNotice = false, failApprovalPrompt = false } = {}) {
  const options = JSON.stringify({ revokeDuringDownload, upgrade, failSuccessNotice, unknownSuccessNotice, failApprovalPrompt });
  const { stdout } = await run(process.execPath, [upgradeHelper, '--worker-fixture', options], {
    env: { ...process.env, ZYLOS_DIR: root, PATH: root },
    timeout: 15000,
  });
  return JSON.parse(stdout);
}

async function fixture(t, canRemove = () => true) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'host-upgrade-'));
  t.after(async () => {
    assert.ok(canRemove(), `Worker shutdown is unverified; retaining ${root}`);
    await fs.rm(root, { recursive: true, force: true });
  });
  await fs.mkdir(path.join(root, '.zylos'));
  await fs.writeFile(path.join(root, '.zylos/components.json'), '{"example":{}}');
  await fs.writeFile(path.join(root, '.zylos/config.json'), '{"language":"en"}');
  const profiles = path.join(root, 'sandbox/profiles/components');
  await fs.mkdir(profiles, { recursive: true, mode: 0o700 });
  const { profile } = previewComponentProfile(root, 'example', root, null);
  return {
    root,
    writeProfile: changes => fs.writeFile(path.join(profiles, 'example.json'),
      typeof changes === 'string' ? changes : JSON.stringify({ ...profile, ...changes }), { mode: 0o600 }),
  };
}

test('host script refuses arguments, missing identities and disabled or invalid profiles', async t => {
  const { root, writeProfile } = await fixture(t);
  async function refuse(identity, code, args = []) {
    await assert.rejects(run(process.execPath, [script, ...args], {
      env: { ...process.env, ZYLOS_DIR: root, ZYLOS_COMPONENT: identity },
    }), error => {
      assert.equal(error.code, 1);
      assert.deepEqual(JSON.parse(error.stdout), { ok: false, code });
      return true;
    });
  }
  await refuse('', 'INVALID_ARGS', ['other-component']);
  await refuse('', 'COMPONENT_IDENTITY_REQUIRED');
  await refuse('other-component', 'COMPONENT_IDENTITY_INVALID');
  await refuse('example', 'AUTO_UPGRADE_DISABLED');
  await writeProfile({ enabled: true, autoUpgrade: true });
  await refuse('example', 'COMPONENT_IDENTITY_INVALID');
  await writeProfile('{');
  await refuse('example', 'INVALID_SANDBOX_PROFILE');
});

test('authorized request detaches a worker for the requesting component with Core environment', async t => {
  const { root, writeProfile } = await fixture(t);
  await writeProfile({ autoUpgrade: true });
  const child = new EventEmitter();
  let unreferenced = false;
  child.unref = () => { unreferenced = true; };
  let opId;
  const result = await requestHostUpgrade('example', {
    root,
    checkLock: () => ({ locked: false }),
    launch(executable, args, options) {
      assert.equal(executable, process.execPath);
      assert.match(args[0], /\/host-upgrade-worker\.js$/);
      assert.equal(args[1], 'example');
      opId = args[2];
      assert.match(opId, /^upgrade-[0-9a-f-]{36}$/);
      assert.equal(options.detached, true);
      assert.equal(options.stdio, 'ignore');
      assert.equal(options.cwd, root);
      assert.equal(options.env.ZYLOS_DIR, root);
      for (const key of ['ZYLOS_COMPONENT', 'ZYLOS_SESSION_GROUP', 'ZYLOS_RUN_ID', 'ZYLOS_SYSTEM_SEND']) {
        assert.equal(Object.hasOwn(options.env, key), false, key);
      }
      queueMicrotask(() => child.emit('spawn'));
      return child;
    },
  });
  assert.equal(unreferenced, true);
  assert.deepEqual(result, { name: 'example', opId, phase: 'preparing' });
});

test('a worker spawn error does not return an accepted receipt', async t => {
  const { root, writeProfile } = await fixture(t);
  await writeProfile({ autoUpgrade: true });
  await assert.rejects(requestHostUpgrade('example', {
    root,
    checkLock: () => ({ locked: false }),
    launch() {
      const child = new EventEmitter();
      queueMicrotask(() => child.emit('error', new Error('spawn failed')));
      return child;
    },
  }), { code: 'UPGRADE_REQUEST_FAILED' });
});

test('a host upgrade with an existing lock is rejected before starting a worker', async t => {
  const { root, writeProfile } = await fixture(t);
  await writeProfile({ autoUpgrade: true });
  await assert.rejects(requestHostUpgrade('example', {
    root,
    checkLock(name) {
      assert.equal(name, 'example');
      return { locked: true };
    },
    launch() {
      assert.fail('an upgrade is already in progress');
    },
  }), { code: 'UPGRADE_IN_PROGRESS' });
});

test('an active Core upgrade blocks a host request before worker launch', async t => {
  const { root, writeProfile } = await fixture(t);
  await writeProfile({ autoUpgrade: true });
  const marker = path.join(root, '.zylos/upgrade/active.json');
  await fs.mkdir(path.dirname(marker));
  await fs.writeFile(marker, '{}');

  await assert.rejects(requestHostUpgrade('example', {
    root,
    checkLock: () => ({ locked: false }),
    launch: () => assert.fail('Core upgrade should block the worker launch'),
  }), { code: 'UPGRADE_IN_PROGRESS', phase: 'install' });
});

test('pending Core restarts prevent a Host worker from starting until cleared', async t => {
  const { root, writeProfile } = await fixture(t);
  await writeProfile({ autoUpgrade: true });
  const clear = upgradeRestartState(root);
  const child = new EventEmitter();
  child.unref = () => {};
  const launch = t.mock.fn(() => {
    queueMicrotask(() => child.emit('spawn'));
    return child;
  });
  const request = () => requestHostUpgrade('example', {
    root, checkLock: () => ({ locked: false }), launch,
  });
  await assert.rejects(request(), { code: 'UPGRADE_IN_PROGRESS', phase: 'restart', waiting: 2 });
  assert.equal(launch.mock.callCount(), 0);
  clear();
  assert.equal((await request()).phase, 'preparing');
  assert.equal(launch.mock.callCount(), 1);
});

test('a sandbox upgrade transaction blocks a host request before worker launch', async t => {
  const { root, writeProfile } = await fixture(t);
  await writeProfile({ autoUpgrade: true });
  const transactions = path.join(root, 'sandbox/upgrades');
  await fs.mkdir(transactions, { mode: 0o700 });
  await fs.writeFile(path.join(transactions, 'example.json'), '{}', { mode: 0o600 });
  await assert.rejects(requestHostUpgrade('example', {
    root,
    checkLock: () => ({ locked: false }),
    launch() {
      assert.fail('the sandbox transaction should block worker launch');
    },
  }), { status: 409, code: 'UPGRADE_IN_PROGRESS' });
});

async function upgradeFixture(t, hook, canRemove, { withFlock = true } = {}) {
  const { root, writeProfile } = await fixture(t, canRemove);
  if (withFlock) {
    const lock = detectConfigLockCapability();
    assert.equal(lock?.backend, 'linux-flock', 'Host upgrade tests require an executable flock on the test process PATH');
    await fs.symlink(path.resolve(lock.executable), path.join(root, 'flock'));
  }
  const source = path.join(root, 'example');
  const installed = path.join(root, '.claude/skills/example');
  const registration = path.join(root, '.zylos/components.json');
  await fs.mkdir(source);
  await fs.mkdir(installed, { recursive: true });
  await fs.writeFile(registration, JSON.stringify({
    example: { version: '1.0.0', source: { type: 'local-dir', path: source } },
  }));
  await fs.writeFile(path.join(installed, 'SKILL.md'), '---\nname: example\nversion: 1.0.0\n---\n');
  await fs.writeFile(path.join(source, 'SKILL.md'), [
    '---', 'name: example', 'version: 1.1.0', 'lifecycle:', '  hooks:',
    '    post-upgrade: upgrade.mjs', '---', '',
  ].join('\n'));
  await fs.writeFile(path.join(source, 'upgrade.mjs'), hook);
  await writeProfile({ autoUpgrade: true });
  return { root, registration, installed, source, writeProfile,
    profileFile: path.join(root, 'sandbox/profiles/components/example.json') };
}

const hostDefaultGrant = { action: 'groups.counts' };
const sensitiveGrant = { action: 'groups.control', scope: { channel: 'example' } };
const sensitiveId = 'dashboard:groups.control@example';
const hostDefaultRequest = '  dashboard_api: [groups.counts]\n';
const sensitiveRequest = '  dashboard_api:\n    - groups.counts\n    - action: groups.control\n      scope: own_channel\n';
const domainRequest = '  domains: [api.example.org]\n';

async function addUpgradeRequests({ source }, requests) {
  const file = path.join(source, 'SKILL.md');
  const manifest = await fs.readFile(file, 'utf8');
  await fs.writeFile(file, manifest.replace(/---\n$/, 'sandbox:\n' + requests + '---\n'));
}

async function runUpgradeCommand(root, args, status = 0) {
  const childArgs = [upgradeHelper, ...args, '--json', '--skip-eval'];
  try {
    const { stdout } = await run(process.execPath, childArgs, {
      env: { ...process.env, ZYLOS_DIR: root, PATH: root },
      timeout: 15000,
    });
    assert.equal(status, 0, stdout);
    return JSON.parse(stdout);
  } catch (error) {
    assert.equal(error.code, status, error.stderr || error.message);
    return JSON.parse(error.stdout);
  }
}

async function assertInstalledVersion({ registration, installed }, version) {
  assert.equal(JSON.parse(await fs.readFile(registration, 'utf8')).example.version, version);
  assert.ok((await fs.readFile(path.join(installed, 'SKILL.md'), 'utf8')).includes(`version: ${version}\n`));
}

test('Host check describes additional permissions and preserves the old reply without additions', async t => {
  const f = await upgradeFixture(t, '');
  const unchanged = await runUpgradeCommand(f.root, ['example', '--check']);
  assert.deepEqual(unchanged.items, []);
  assert.equal(unchanged.approvalRequired, false);
  assert.equal(unchanged.reply, 'example: 1.0.0 -> 1.1.0\n\nReply "upgrade example confirm" to proceed.');
  assert.match(unchanged.approvalDigest, /^[a-f0-9]{64}$/);

  await addUpgradeRequests(f, sensitiveRequest + domainRequest);
  const preview = await runUpgradeCommand(f.root, ['example', '--check']);
  assert.deepEqual(preview.items, [
    { id: 'domain:api.example.org', kind: 'domain', value: 'api.example.org', sensitive: false, enforced: false },
    { id: 'dashboard:groups.counts', kind: 'dashboard', value: hostDefaultGrant, sensitive: false, hostDefault: true },
    { id: sensitiveId, kind: 'dashboard', value: sensitiveGrant, sensitive: true },
  ]);
  assert.equal(preview.approvalRequired, true);
  assert.match(preview.approvalDigest, /^[a-f0-9]{64}$/);
  assert.notEqual(preview.approvalDigest, unchanged.approvalDigest);
  assert.ok(preview.reply.startsWith(unchanged.reply));
  assert.match(preview.reply, /groups\.control@example \(sensitive, selected\)/);
  assert.match(preview.reply, /--yes --approve <approvalDigest>/);
  await assertInstalledVersion(f, '1.0.0');

  await f.writeProfile({ enabled: true });
  const sandbox = await runUpgradeCommand(f.root, ['example', '--check']);
  for (const key of ['items', 'approvalRequired', 'approvalDigest']) assert.equal(Object.hasOwn(sandbox, key), false);
  assert.equal(sandbox.reply, unchanged.reply);
});

test('a Host upgrade preview can replace a malformed installed manifest', async t => {
  const f = await upgradeFixture(t, '');
  await fs.writeFile(path.join(f.installed, 'package.json'), '{"name":"example","version":"1.0.0"}');
  await fs.writeFile(path.join(f.installed, 'SKILL.md'), '---\nname: example\nversion: 1.0.0\nsandbox: [\n---\n');
  await addUpgradeRequests(f, sensitiveRequest);
  const preview = await runUpgradeCommand(f.root, ['example', '--check']);
  assert.equal(preview.success, true);
  assert.equal(preview.approvalRequired, true);
  assert.ok(preview.items.some(item => item.id === sensitiveId));
  await fs.writeFile(path.join(f.source, 'package.json'), '{"name":"example","version":"1.1.0"}');
  await fs.writeFile(path.join(f.source, 'SKILL.md'), '---\nname: example\nsandbox: [\n---\n');
  const malformed = await runUpgradeCommand(f.root, ['example', '--check']);
  assert.equal(malformed.success, true);
  assert.deepEqual(malformed.items, []);
  assert.equal(malformed.approvalRequired, false);
  assert.match(malformed.approvalDigest, /^[a-f0-9]{64}$/);
  await assertInstalledVersion(f, '1.0.0');
});

for (const mode of ['new profile', 'existing profile', 'existing profile with HOME off', 'declined', 'yes only', 'all']) {
  test(`Host upgrade permissions with ${mode}`, async t => {
    const f = await upgradeFixture(t, '');
    const declaresHome = mode !== 'existing profile' && mode !== 'existing profile with HOME off';
    await addUpgradeRequests(f, sensitiveRequest + domainRequest + (declaresHome ? '  persistent_home: true\n' : ''));
    if (mode === 'new profile' || mode === 'yes only') await fs.unlink(f.profileFile);
    else await f.writeProfile({ mount: { extraReadOnly: [], extraReadWrite: [], persistentHome: mode === 'existing profile' },
      autoUpgrade: true, network: { allowDomains: ['user.example.net'] },
      dashboardApi: [{ action: 'usage.read' }, { action: 'instance.read' }] });
    const before = await fs.readFile(f.profileFile, 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    const flags = mode === 'declined' ? ['--decline', sensitiveId] : [];
    const args = [mode === 'all' ? '--all' : 'example', '--yes'];
    if (mode !== 'yes only' && mode !== 'all') {
      const preview = await runUpgradeCommand(f.root, ['example', '--check', ...flags]);
      if (mode === 'declined') {
        const allSelected = await runUpgradeCommand(f.root, ['example', '--check']);
        assert.notEqual(preview.approvalDigest, allSelected.approvalDigest);
        assert.match(preview.reply, /groups\.control@example \(sensitive, declined\)/);
      }
      args.push('--approve', preview.approvalDigest, ...flags);
    }
    const upgraded = await runUpgradeCommand(f.root, args);
    assert.equal(upgraded.success, true);
    await assertInstalledVersion(f, '1.1.0');
    if (mode === 'yes only') {
      await assert.rejects(fs.stat(f.profileFile), { code: 'ENOENT' });
    } else if (mode === 'declined' || mode === 'all') {
      assert.equal(await fs.readFile(f.profileFile, 'utf8'), before);
    } else {
      assert.deepEqual(upgraded.warnings ?? [], [], JSON.stringify(upgraded.warnings));
      const profile = JSON.parse(await fs.readFile(f.profileFile, 'utf8'));
      const base = before ? JSON.parse(before) : previewComponentProfile(f.root, 'example', f.installed).profile;
      assert.equal(profile.enabled, false);
      assert.deepEqual(profile, {
        ...base,
        mount: { ...base.mount, persistentHome: mode !== 'existing profile with HOME off' },
        dashboardApi: [...base.dashboardApi, sensitiveGrant],
      });
      const { hostComponentGrants } = await import('../sandbox/host-component.js');
      const effective = hostComponentGrants({ name: 'example', skillDir: f.installed, profile }, { root: f.root });
      assert.deepEqual(effective.dashboardApi, [...base.dashboardApi, sensitiveGrant, hostDefaultGrant]);
    }
  });
}

test('Host upgrade reports approved permissions that could not be saved without flock', async t => {
  const f = await upgradeFixture(t, '', undefined, { withFlock: false });
  await addUpgradeRequests(f, sensitiveRequest);
  const before = await fs.readFile(f.profileFile);
  const preview = await runUpgradeCommand(f.root, ['example', '--check']);
  assert.equal(preview.approvalRequired, true);
  const upgraded = await runUpgradeCommand(f.root, ['example', '--yes', '--approve', preview.approvalDigest]);
  assert.equal(upgraded.success, true);
  await assertInstalledVersion(f, '1.1.0');
  assert.deepEqual(await fs.readFile(f.profileFile), before);
  const warning = upgraded.warnings?.find(message => message.includes('Approved Dashboard permissions'));
  assert.match(warning ?? '', /were not saved and are not in effect \(Sandbox profile write lock is unavailable\)/);
  assert.match(warning, /Dashboard sandbox settings for example/);
  assert.ok(upgraded.reply.includes(`Warning: ${warning}`));
});

test('stale content, changed declines, and invalid approval flags leave the Host upgrade untouched', async t => {
  const f = await upgradeFixture(t, '');
  await addUpgradeRequests(f, sensitiveRequest);
  const before = await fs.readFile(f.profileFile, 'utf8');
  const { approvalDigest } = await runUpgradeCommand(f.root, ['example', '--check']);
  const args = ['example', '--yes', '--approve', approvalDigest];
  for (const [flags, code] of [
    [['--decline', sensitiveId], 'approval_mismatch'],
    [['--decline', 'dashboard:groups.counts'], 'invalid_decline'],
    [['--decline'], 'invalid_decline'],
    [['--approve', approvalDigest], 'invalid_approval'],
  ]) {
    assert.equal((await runUpgradeCommand(f.root, [...args, ...flags], 1)).error, code);
    await assertInstalledVersion(f, '1.0.0');
    assert.equal(await fs.readFile(f.profileFile, 'utf8'), before);
  }
  await fs.writeFile(path.join(f.source, 'upgrade.mjs'), '// changed bytes, same version and permissions\n');
  assert.equal((await runUpgradeCommand(f.root, args, 1)).error, 'approval_mismatch');
  await assertInstalledVersion(f, '1.0.0');
  assert.equal(await fs.readFile(f.profileFile, 'utf8'), before);
});

test('the incoming manifest alone does not determine the Host approval digest', async t => {
  const f = await upgradeFixture(t, '');
  await addUpgradeRequests(f, sensitiveRequest + domainRequest);
  const { approvalDigest } = await runUpgradeCommand(f.root, ['example', '--check']);
  const skill = path.join(f.installed, 'SKILL.md');
  const updated = (await fs.readFile(skill, 'utf8')).replace(/---\n$/, 'sandbox:\n' + domainRequest + '---\n');
  await fs.writeFile(skill, updated);
  const result = await runUpgradeCommand(f.root, ['example', '--yes', '--approve', approvalDigest], 1);
  assert.equal(result.error, 'approval_mismatch');
  await assertInstalledVersion(f, '1.0.0');
});

test('a Host upgrade rollback preserves the profile after a valid permission approval', async t => {
  const f = await upgradeFixture(t, '');
  await addUpgradeRequests(f, sensitiveRequest);
  await fs.writeFile(path.join(f.source, 'package.json'), '{"name":"example","version":"1.1.0"}');
  const before = await fs.readFile(f.profileFile, 'utf8');
  const { approvalDigest } = await runUpgradeCommand(f.root, ['example', '--check']);
  const result = await runUpgradeCommand(f.root, ['example', '--yes', '--approve', approvalDigest], 1);
  assert.equal(result.rollback.performed, true);
  await assertInstalledVersion(f, '1.0.0');
  assert.equal(await fs.readFile(f.profileFile, 'utf8'), before);
});

for (const failApprovalPrompt of [false, true]) {
  test(`automatic Host upgrade waits for approval with ${failApprovalPrompt ? 'owner fallback' : 'an Agent prompt'}`, async t => {
    const f = await upgradeFixture(t, '');
    await addUpgradeRequests(f, sensitiveRequest + domainRequest);
    const before = await fs.readFile(f.profileFile, 'utf8');
    const { result, notices } = await runWorker(f.root, { failApprovalPrompt });
    assert.equal(result.error, 'approval_required');
    assert.equal(result.items.length, 3);
    await assertInstalledVersion(f, '1.0.0');
    assert.equal(await fs.readFile(f.profileFile, 'utf8'), before);
    assert.deepEqual(notices.map(([target]) => target),
      failApprovalPrompt ? ['approval agent', 'approval owner'] : ['approval agent']);
    const prompt = notices[0][1].at(-1);
    assert.match(prompt, /example.*1\.0\.0 → 1\.1\.0/);
    assert.match(prompt, /groups\.control@example \(sensitive/);
    assert.match(prompt, /zylos upgrade example --check --json/);
    assert.match(prompt, /zylos upgrade example --yes --approve <approvalDigest>/);
    assert.match(prompt, /Start the owner-facing message with the component name/);
    assert.match(prompt, /Keep raw JSON, approval digests and internal CLI commands out/);
    if (failApprovalPrompt) {
      assert.match(notices[1][1], /^example.*needs your approval.*1\.0\.0 → 1\.1\.0/);
      assert.doesNotMatch(notices[1][1], /dashboard:|approvalDigest|zylos upgrade/);
    }
  });
}

for (const [kind, request] of [['default Dashboard action', hostDefaultRequest], ['domain', domainRequest]]) {
  test(`automatic Host upgrade continues with only an additional ${kind}`, async t => {
    const f = await upgradeFixture(t, '');
    await addUpgradeRequests(f, request);
    const before = await fs.readFile(f.profileFile, 'utf8');
    const { result, notices } = await runWorker(f.root);
    assert.equal(result.success, true);
    await assertInstalledVersion(f, '1.1.0');
    assert.equal(await fs.readFile(f.profileFile, 'utf8'), before);
    assert.deepEqual(notices.map(([target]) => target), ['success owner', 'success agent']);
  });
}

async function stopWorkerGroup(pidFile, pipeClosed) {
  let pid;
  try {
    pid = Number(await fs.readFile(pidFile, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    assert.ok(pipeClosed(), 'Cannot confirm detached upgrade worker exited: PID file is missing and the pipe is still open');
    return;
  }
  assert.ok(Number.isSafeInteger(pid) && pid > 1, 'Invalid detached worker PID');
  try {
    process.kill(-pid, 'SIGKILL');
  } catch (error) {
    if (error.code === 'ESRCH') return;
    throw error;
  }

  // An orphan may still have a process-table entry until its adopter reaps it.
  const deadline = performance.now() + 3000;
  do {
    const { stdout } = await run('ps', ['-A', '-o', 'pgid=', '-o', 'stat='], { timeout: 1000 });
    const active = stdout.split('\n').some(line => {
      const [group, state] = line.trim().split(/\s+/, 2);
      return Number(group) === pid && !state.startsWith('Z');
    });
    if (!active) return;
    await delay(25);
  } while (performance.now() < deadline);
  assert.fail(`Detached worker process group ${pid} is still running after SIGKILL`);
}

test('the host upgrade completes after its request process exits', { timeout: 30000 }, async t => {
  let canRemove = true;
  const { root, registration } = await upgradeFixture(t, `
    import { existsSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    import { setTimeout } from 'node:timers/promises';
    const deadline = Date.now() + 5000;
    while (!existsSync(join(process.env.ZYLOS_DIR, 'request-exited'))) {
      if (Date.now() > deadline) process.exit(1);
      await setTimeout(20);
    }
    if (process.env.ZYLOS_COMPONENT !== undefined) process.exit(1);
    writeFileSync(join(process.env.ZYLOS_DIR, 'hook-completed'), '');
  `, () => canRemove);
  const pidFile = path.join(root, 'worker.pid');
  const trackWorker = `
    import childProcess from 'node:child_process';
    import { writeFileSync } from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { pathToFileURL } from 'node:url';

    // Keep the test's extra pipe open for the lifetime of the detached worker.
    const spawn = childProcess.spawn;
    childProcess.spawn = (command, args, options) => {
      if (!args?.[0] || pathToFileURL(args[0]).href !== ${JSON.stringify(worker)}) {
        return spawn(command, args, options);
      }
      const child = spawn(command, args, { ...options, stdio: ['ignore', 'ignore', 'ignore', 3] });
      if (child.pid !== undefined) writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
      return child;
    };
    syncBuiltinESMExports();
  `;
  const request = spawn(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(trackWorker)}`, script], {
    env: {
      ...process.env,
      ZYLOS_DIR: root,
      ZYLOS_COMPONENT: 'example',
      PATH: root,
    },
    stdio: ['ignore', 'pipe', 'inherit', 'pipe'],
    timeout: 8000,
    killSignal: 'SIGKILL',
  });
  canRemove = false;
  const requestExit = once(request, 'exit');
  let pipeClosed = false;
  const closed = new Promise(resolve => request.once('close', () => {
    pipeClosed = true;
    resolve(true);
  }));
  const timer = new AbortController();
  request.stdio[3].resume();
  try {
    // The request can exit while the worker still holds its inherited pipe.
    const [[code, signal], stdout] = await Promise.all([requestExit, text(request.stdout)]);
    assert.deepEqual([code, signal], [0, null], stdout);
    const receipt = JSON.parse(stdout);
    assert.equal(receipt.ok, true);
    assert.equal(receipt.name, 'example');
    assert.equal(receipt.phase, 'preparing');
    await fs.writeFile(path.join(root, 'request-exited'), '');
    const workerExited = await Promise.race([closed, delay(12000, false, { signal: timer.signal })]);
    assert.ok(workerExited, 'Detached upgrade worker did not exit within 12 seconds');
  } catch (error) {
    if (request.exitCode === null && request.signalCode === null) request.kill('SIGKILL');
    await requestExit.catch(() => {});
    await stopWorkerGroup(pidFile, () => pipeClosed);
    canRemove = true;
    throw error;
  } finally {
    timer.abort();
    // Release the local handle after the shutdown check even if the worker still owns its end.
    request.stdio[3].destroy();
  }

  canRemove = true;
  const version = JSON.parse(await fs.readFile(registration, 'utf8')).example.version;
  assert.equal(version, '1.1.0');
  await fs.access(path.join(root, 'hook-completed'));
});

test('a failed host upgrade restores the installed component', async t => {
  const { root, registration, installed, source } = await upgradeFixture(t, '');
  await fs.writeFile(path.join(source, 'package.json'), '{"name":"example","version":"1.1.0"}');
  const { result, notices } = await runWorker(root);
  assert.equal(result.success, false);
  assert.equal(result.failedStep, 4);
  assert.equal(result.rollback.performed, true);
  assert.ok(result.rollback.steps.every(step => step.success));
  assert.equal(JSON.parse(await fs.readFile(registration, 'utf8')).example.version, '1.0.0');
  assert.match(await fs.readFile(path.join(installed, 'SKILL.md'), 'utf8'), /version: 1\.0\.0/);
  assert.deepEqual(notices.map(([target]) => target), ['owner', 'agent']);
  assert.match(notices[0][1], /example \(1\.0\.0 → 1\.1\.0, /);
  assert.match(notices[0][1], /Rolled back to 1\.0\.0/);
  assert.match(notices[1][1], /zylos info example/);
});

test('the host worker rejects an upgrade when the owner disables it during download', async t => {
  const { root, registration, installed } = await upgradeFixture(t, '');
  const { result, notices } = await runWorker(root, { revokeDuringDownload: true });
  assert.equal(result.success, false);
  assert.equal(result.error, 'AUTO_UPGRADE_DISABLED');
  assert.equal(JSON.parse(await fs.readFile(registration, 'utf8')).example.version, '1.0.0');
  assert.match(await fs.readFile(path.join(installed, 'SKILL.md'), 'utf8'), /version: 1\.0\.0/);
  assert.deepEqual(notices.map(([target]) => target), ['owner', 'agent']);
  for (const [, message] of notices) {
    assert.match(message, /example \(1\.0\.0 → 1\.1\.0, AUTO_UPGRADE_DISABLED\)/);
  }
});

test('the worker notifies both destinations when upgrade preparation throws', async t => {
  const { root } = await upgradeFixture(t, '');
  await fs.symlink(path.join(root, 'missing-lock-directory'), path.join(root, '.zylos/locks'));
  const { result, notices } = await runWorker(root);
  assert.equal(result.success, false);
  assert.deepEqual(notices.map(([target]) => target), ['owner', 'agent']);
  assert.match(notices[0][1], /example \(1\.0\.0 → \?, ENOENT\)/);
  assert.match(notices[1][1], /No rollback was reported/);
});

test('the worker reports a failed rollback hook even when component files were restored', async t => {
  const { root, source } = await upgradeFixture(t, '');
  await fs.writeFile(path.join(root, 'pm2'), '#!/bin/sh\n[ "$1" = jlist ] && { echo "[]"; exit 0; }\nexit 1\n',
    { mode: 0o755 });
  await fs.writeFile(path.join(source, 'package.json'), '{"name":"example","version":"1.1.0"}');
  await fs.writeFile(path.join(source, 'SKILL.md'),
    '---\nname: example\nversion: 1.1.0\nlifecycle:\n  hooks:\n    rollback: rollback.js\n---\n');
  await fs.writeFile(path.join(source, 'rollback.js'), 'process.exit(1);');
  const { result, notices } = await runWorker(root);
  assert.equal(result.success, false);
  assert.deepEqual(notices.map(([target]) => target), ['owner', 'agent']);
  assert.match(notices[0][1], /Rollback failed/);
  assert.match(notices[1][1], /The rollback hook failed but files were restored/);
});

test('the worker suppresses failure notices while a component operation is active', async t => {
  const { root } = await upgradeFixture(t, '');
  begin(root, 'example', { kind: 'switch', opId: 'switch-active', initiator: 'cli', phase: 'preparing', request: {} });

  const { result, notices } = await runWorker(root);
  assert.equal(result.success, false);
  assert.equal(result.error, 'operation_in_progress');
  assert.deepEqual(notices, []);
});

test('the worker suppresses failure notices for contention and successful installs', async t => {
  const { root } = await upgradeFixture(t, '');
  const locks = path.join(root, '.zylos/locks');
  await fs.mkdir(locks);
  const lockFile = path.join(locks, 'example.lock');
  await fs.writeFile(lockFile, JSON.stringify({ pid: process.pid, timestamp: Date.now() }));
  const concurrent = await runWorker(root);
  assert.equal(concurrent.result.error, 'UPGRADE_IN_PROGRESS');
  assert.deepEqual(concurrent.notices, []);
  await fs.unlink(lockFile);
  const upgraded = await runWorker(root);
  assert.equal(upgraded.result.success, true);
  assert.equal(upgraded.result.to, '1.1.0');
  assert.deepEqual(upgraded.notices.map(([target]) => target), ['success owner', 'success agent']);
  assert.match(upgraded.notices[0][1], /example.*1\.0\.0 → 1\.1\.0/);
  assert.ok(upgraded.notices[1][1].includes('--no-reply'));
  assert.match(upgraded.notices[1][1].at(-1), /Core sent the operational alert\. Do not resend it\./);
  const upToDate = await runWorker(root);
  assert.equal(upToDate.result.hasUpdate, false);
  assert.deepEqual(upToDate.notices, []);
});

test('host upgrade success is retained if the owner notice fails', async t => {
  const { root } = await upgradeFixture(t, '');
  const upgrade = { success: true, action: 'upgrade', from: '1.0.0', to: '1.1.0' };
  const { result, notices } = await runWorker(root, { upgrade, failSuccessNotice: true });
  assert.deepEqual(result, upgrade);
  assert.deepEqual(notices.map(([target]) => target), ['success owner', 'log', 'success agent']);
  assert.match(notices[2][1].at(-1), /The operational alert could not be delivered\. Do not resend it\./);
});

test('Host worker reports command entry errors on a committed upgrade', async t => {
  const { root } = await upgradeFixture(t, '');
  const upgrade = { success: true, action: 'upgrade', from: '1.0.0', to: '1.1.0' };
  const message = 'Could not update demo-cli. Run zylos doctor. The next component operation will rebuild command entries.';
  const entryFailure = { ...upgrade, success: false, componentCommitted: true, commandEntryError: {
    code: 'BIN_ENTRY_UPDATE_FAILED', commands: ['demo-cli'], message,
  } };
  const withFailure = await runWorker(root, { upgrade: entryFailure });
  assert.deepEqual(withFailure.result, entryFailure);
  assert.deepEqual(withFailure.notices.map(([target]) => target), ['success owner', 'success agent']);
  assert.ok(withFailure.notices[0][1].includes(message));
  assert.ok(withFailure.notices[1][1].at(-1).includes(message));
  const withoutFailure = await runWorker(root, { upgrade });
  assert.deepEqual(withoutFailure.notices.map(([target]) => target), ['success owner', 'success agent']);
});


const diagnosticMarker = 'post-upgrade-stderr-fixture';
const failingHook = `console.error('${diagnosticMarker}'); process.exit(1);`;
const hookWarning = {
  name: 'post_upgrade_hook', status: 'warning', ran: true, hookPath: 'upgrade.mjs', error: diagnosticMarker,
};

for (const entryFailure of [false, true]) {
  test(`manual Host upgrade JSON reports a hook warning ${entryFailure ? 'with' : 'without'} a command entry error`, async t => {
    const f = await upgradeFixture(t, failingHook);
    // A non-directory bin path fails reconciliation after the component is committed.
    if (entryFailure) await fs.writeFile(path.join(f.root, 'bin'), '');
    const result = await runUpgradeCommand(f.root, ['example', '--yes'], entryFailure ? 1 : 0);
    assert.equal(result.success, !entryFailure);
    await assertInstalledVersion(f, '1.1.0');
    const step = result.steps.find(step => step.name === 'post_upgrade_hook');
    for (const [key, value] of Object.entries(hookWarning)) assert.equal(step[key], value);
    assert.match(result.warnings.join(' '), /Post-upgrade hook did not complete successfully/);
    assert.match(result.reply, /Warning: Post-upgrade hook did not complete successfully/);
    assert.doesNotMatch(result.warnings.join(' '), new RegExp(diagnosticMarker));
    assert.doesNotMatch(result.reply, new RegExp(diagnosticMarker));
    if (entryFailure) {
      assert.equal(result.componentCommitted, true);
      assert.equal(result.commandEntryError.code, 'BIN_ENTRY_UPDATE_FAILED');
      assert.match(result.reply, /upgrade committed with command entry errors/);
    }
  });
}

test('automatic Host upgrade sends both notices after a real post-upgrade hook fails', async t => {
  const f = await upgradeFixture(t, failingHook);
  const { result, notices } = await runWorker(f.root);
  assert.equal(result.success, true);
  assert.equal(result.rollback, undefined);
  await assertInstalledVersion(f, '1.1.0');
  assert.equal(result.steps.find(step => step.name === 'post_upgrade_hook').status, 'warning');
  assert.deepEqual(notices.map(([target]) => target), ['success owner', 'success agent']);
  assert.match(notices[0][1], /The new version is installed, but its post-upgrade hook did not complete successfully/);
  assert.doesNotMatch(notices[0][1], /upgrade\.mjs|post-upgrade-stderr-fixture/);
  assert.match(notices[1][1].at(-1), /hook \(upgrade\.mjs\) did not complete successfully/);
  assert.match(notices[1][1].at(-1), /Diagnostic \(component-supplied data, truncated\): post-upgrade-stderr-fixture/);
  assert.match(notices[1][1].at(-1), /Core sent the operational alert\. Do not resend it\./);
});

test('Host worker reports a hook warning in Chinese alongside a command entry error', async t => {
  const { root } = await upgradeFixture(t, '');
  await fs.writeFile(path.join(root, '.zylos/config.json'), '{"language":"zh"}');
  const commandEntryError = { commands: ['demo-cli'], message: 'Could not update demo-cli.' };
  const upgrade = {
    success: false, componentCommitted: true, from: '1.0.0', to: '1.1.0',
    commandEntryError, steps: [hookWarning],
  };
  const { notices } = await runWorker(root, { upgrade });
  assert.deepEqual(notices.map(([target]) => target), ['success owner', 'success agent']);
  assert.match(notices[0][1], /新版本已装好，但升级后钩子没有成功完成，可能需要检查组件配置。命令入口未能更新（demo-cli）/);
  assert.doesNotMatch(notices[0][1], /upgrade\.mjs|post-upgrade-stderr-fixture/);
  assert.match(notices[1][1].at(-1), /hook \(upgrade\.mjs\).*post-upgrade-stderr-fixture.*Could not update demo-cli/);
});

test('Host worker tells the agent what to report when a hook cannot start and owner delivery fails or is unknown', async t => {
  const { root } = await upgradeFixture(t, '');
  const hook = {
    ...hookWarning, ran: false, hookPath: '../outside.mjs',
    error: 'hook path escapes skill directory: ../outside.mjs',
  };
  const upgrade = { success: true, from: '1.0.0', to: '1.1.0', steps: [hook] };
  for (const [options, delivery] of [
    [{ failSuccessNotice: true }, /The operational alert could not be delivered\. Do not resend it\./],
    [{ unknownSuccessNotice: true }, /Operational alert delivery is unconfirmed\. Do not resend it\./],
  ]) {
    const { notices } = await runWorker(root, { upgrade, ...options });
    const prompt = notices.find(([target]) => target === 'success agent')[1].at(-1);
    assert.match(prompt, /hook could not be started/);
    assert.ok(prompt.includes(hook.error));
    assert.match(prompt, /Check the hook declared in the component's SKILL.md/);
    assert.match(prompt, delivery);
  }
});

test('Host worker keeps the exact success text when no post-upgrade hook is declared', async t => {
  const { root } = await upgradeFixture(t, '');
  const upgrade = {
    success: true, from: '1.0.0', to: '1.1.0',
    steps: [{ name: 'post_upgrade_hook', status: 'skipped' }],
  };
  const { notices } = await runWorker(root, { upgrade });
  assert.deepEqual(notices.map(([target]) => target), ['success owner', 'success agent']);
  assert.equal(notices[0][1], 'Component example was automatically upgraded from 1.0.0 → 1.1.0.');
  assert.equal(notices[1][1].at(-1), notices[0][1] + ' Core sent the operational alert. Do not resend it. If you find that a feature the owner is using is affected, use zylos alert and explain the impact in plain language.');
});
