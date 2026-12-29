import { EventEmitter } from 'node:events';
import { requestHostUpgrade } from '../../../../cli/lib/sandbox/host-upgrade-request.js';
import { upgradeRestartState } from '../../../../test/helpers/upgrade-restart-state.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { previewComponentProfile } from '../../../../cli/lib/sandbox/profile.js';
import { main } from '../upgrade-check.js';

const initialTime = '2026-01-01T06:00:00.000Z';

function fixture(t, overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'daily-upgrade-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const componentsFile = path.join(root, '.zylos', 'components.json');
  const resultFile = path.join(root, 'result.json');
  const noticesFile = overrides.noticesFile ?? path.join(root, 'upgrade-check-notices.json');
  fs.mkdirSync(path.dirname(componentsFile));
  fs.writeFileSync(componentsFile, JSON.stringify({
    example: { repo: 'test/example', version: '1.0.0' },
  }));
  const requests = [];
  const reminders = [];
  const logs = [];
  let latest = '1.1.0';
  const options = {
    root, componentsFile, resultFile, noticesFile,
    run: () => '1.0.0',
    now: () => new Date(initialTime),
    latestTag: () => ({ version: latest }),
    readAutoUpgrade: () => null,
    requestHost: (...args) => {
      requests.push(['host', ...args]);
      return { phase: 'preparing', opId: 'host-job' };
    },
    requestSandbox: (...args) => {
      requests.push(['sandbox', ...args]);
      return { status: 202, phase: 'preparing', opId: 'sandbox-job' };
    },
    enqueue: args => {
      reminders.push(args[2]);
      return { ok: true, output: 'control 42' };
    },
    logger: message => logs.push(message),
    ...overrides,
  };
  return {
    root, noticesFile, requests, reminders, logs,
    run: (changes = {}) => main({ ...options, ...changes }),
    readState: () => JSON.parse(fs.readFileSync(noticesFile, 'utf8')).components,
    setLatest: version => { latest = version; },
    setInstalled: version => fs.writeFileSync(componentsFile, JSON.stringify({
      example: { repo: 'test/example', version },
    })),
  };
}

for (const [label, grants, expectedMode] of [
  ['sandbox profile with auto-upgrade on', { enabled: true, autoUpgrade: true }, 'sandbox'],
  ['sandbox profile with auto-upgrade off', { enabled: true, autoUpgrade: false }, null],
  ['host profile with auto-upgrade on', { enabled: false, autoUpgrade: true }, 'host'],
  ['host profile with auto-upgrade off', { enabled: false, autoUpgrade: false }, null],
  ['missing profile', null, null],
]) {
  test(`the daily check honors a ${label}`, async t => {
    const check = fixture(t, { readAutoUpgrade: undefined });
    const directory = path.join(check.root, 'sandbox', 'profiles', 'components');
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (grants) {
      const { profile } = previewComponentProfile(check.root, 'example', check.root, null);
      fs.writeFileSync(path.join(directory, 'example.json'), JSON.stringify({ ...profile, ...grants }), { mode: 0o600 });
    }

    await check.run();
    const expectedRequests = {
      host: [['host', 'example', check.root]],
      sandbox: [['sandbox', check.root, 'example', { automatic: true }]],
    };
    assert.deepEqual(check.requests, expectedRequests[expectedMode] ?? []);
    assert.equal(check.reminders.length, 1);
    assert.equal(check.reminders[0].includes('example 1.0.0'), expectedMode === null);
    assert.doesNotMatch(check.logs.join('\n'), /failed to read autoUpgrade/);
  });
}

test('the real Host guard defers daily upgrades and reminders until Core restarts finish', async t => {
  const launch = t.mock.fn(() => {
    const child = new EventEmitter();
    child.unref = () => {};
    queueMicrotask(() => child.emit('spawn'));
    return child;
  });
  const check = fixture(t, {
    readAutoUpgrade: undefined,
    latestTag: repo => ({ version: repo === 'test/example' ? '1.1.0' : '1.0.0' }),
    requestHost: (name, root) => requestHostUpgrade(name, { root, launch, checkLock: () => ({ locked: false }) }),
  });
  const directory = path.join(check.root, 'sandbox/profiles/components');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const { profile } = previewComponentProfile(check.root, 'example', check.root, null);
  fs.writeFileSync(path.join(directory, 'example.json'), JSON.stringify({ ...profile, enabled: false, autoUpgrade: true }), { mode: 0o600 });

  const clear = upgradeRestartState(check.root);
  await check.run();
  assert.equal(launch.mock.callCount(), 0);
  assert.deepEqual(check.reminders, []);
  assert.match(check.logs.join('\n'), /automatic upgrade for example was not started \(UPGRADE_IN_PROGRESS\)/);
  clear();
  await check.run();
  assert.equal(launch.mock.callCount(), 1);
  assert.deepEqual(check.reminders, []);
  assert.equal(check.readState().example.autoStarted, '1.1.0');
});

for (const mode of ['host', 'sandbox']) {
  test(`the daily check starts an opted-in ${mode} upgrade and only reminds about Core`, async t => {
    const upgraded = fixture(t, { readAutoUpgrade: name => {
      assert.equal(name, 'example');
      return mode;
    } });
    const result = await upgraded.run();
    assert.deepEqual(upgraded.requests, [mode === 'host'
      ? ['host', 'example', upgraded.root]
      : ['sandbox', upgraded.root, 'example', { automatic: true }]]);
    assert.equal(result.components.example.updateAvailable, true);
    assert.equal(upgraded.reminders.length, 1);
    assert.match(upgraded.reminders[0], /zylos-core 1\.0\.0 → 1\.1\.0/);
    assert.doesNotMatch(upgraded.reminders[0], /example/);
    assert.deepEqual(upgraded.readState(), {
      example: { autoStarted: '1.1.0', autoStartedAt: initialTime }, 'zylos-core': { notified: '1.1.0' },
    });
  });

  for (const [label, checkedAt] of [
    ['at one hour', '2026-01-01T07:00:00.000Z'],
    ['after two hours', '2026-01-01T08:00:00.000Z'],
  ]) {
    test(`an accepted ${mode} upgrade still available ${label} is reminded once without a retry`, async t => {
      const check = fixture(t, { readAutoUpgrade: () => mode });
      await check.run();
      assert.equal(check.reminders.length, 1);
      assert.doesNotMatch(check.reminders[0], /example/);
      await check.run({ now: () => new Date(checkedAt) });
      assert.equal(check.requests.length, 1);
      assert.equal(check.reminders.length, 2);
      assert.match(check.reminders[1], /example 1\.0\.0 → 1\.1\.0/);
      await check.run({ now: () => new Date(checkedAt) });
      assert.equal(check.requests.length, 1);
      assert.equal(check.reminders.length, 2);
    });
  }

  test(`an accepted ${mode} upgrade still available after ten minutes is skipped`, async t => {
    const check = fixture(t, { readAutoUpgrade: () => mode });
    await check.run();
    await check.run({ now: () => new Date('2026-01-01T06:10:00.000Z') });
    assert.equal(check.requests.length, 1);
    assert.equal(check.reminders.length, 1);
    assert.doesNotMatch(check.reminders[0], /example/);
  });

  test(`an accepted ${mode} upgrade that reached the new version is not reminded`, async t => {
    const check = fixture(t, { readAutoUpgrade: () => mode });
    await check.run();
    check.setInstalled('1.1.0');
    await check.run({ now: () => new Date('2026-01-01T08:00:00.000Z') });
    assert.equal(check.requests.length, 1);
    assert.equal(check.reminders.length, 1);
    assert.doesNotMatch(check.reminders[0], /example/);
  });
}

for (const autoStartedAt of [undefined, 'invalid', 123]) {
  test(`an accepted version with timestamp ${autoStartedAt} is immediately eligible for a reminder`, async t => {
    const check = fixture(t, { readAutoUpgrade: () => 'host' });
    fs.writeFileSync(check.noticesFile, JSON.stringify({ components: {
      example: { autoStarted: '1.1.0', autoStartedAt },
    } }));
    await check.run();
    assert.deepEqual(check.requests, []);
    assert.equal(check.reminders.length, 1);
    assert.match(check.reminders[0], /example 1\.0\.0 → 1\.1\.0/);
  });
}

test('components with opt-in off or an unreadable profile are eligible for reminders only', async t => {
  const check = fixture(t);
  await check.run({ readAutoUpgrade: () => { throw new Error('profile unavailable'); } });
  assert.match(check.logs.join('\n'), /failed to read autoUpgrade for example/);
  assert.deepEqual(check.requests, []);
  assert.match(check.reminders[0], /example 1\.0\.0 → 1\.1\.0/);
  check.setLatest('1.2.0');
  await check.run();
  assert.deepEqual(check.requests, []);
  assert.match(check.reminders[1], /example 1\.0\.0 → 1\.2\.0/);
});

test('check-only runs skip the grant, requests, reminders and notice file', async t => {
  const check = fixture(t, { readAutoUpgrade: () => assert.fail('read grant in check-only mode') });
  const result = await check.run({ notify: false });
  assert.equal(result.components.example.updateAvailable, true);
  assert.equal(fs.existsSync(check.noticesFile), false);
  fs.writeFileSync(check.noticesFile, '{');
  await check.run({ notify: false });
  assert.equal(fs.readFileSync(check.noticesFile, 'utf8'), '{');
  assert.deepEqual(check.requests, []);
  assert.deepEqual(check.reminders, []);
  assert.doesNotMatch(check.logs.join('\n'), /notice state/);
});

test('host exceptions and sandbox conflict responses suppress reminders without recording the collision', async t => {
  const check = fixture(t);
  await check.run({
    readAutoUpgrade: () => 'host',
    requestHost: () => { throw Object.assign(new Error(), { code: 'UPGRADE_IN_PROGRESS' }); },
  });
  await check.run({
    readAutoUpgrade: () => 'sandbox',
    requestSandbox: () => ({ status: 409, code: 'UPGRADE_IN_PROGRESS' }),
  });
  assert.equal(check.reminders.length, 1);
  assert.doesNotMatch(check.reminders[0], /example/);
  assert.equal(check.readState().example, undefined);
  assert.equal(check.logs.filter(line => line.includes('UPGRADE_IN_PROGRESS')).length, 2);
  await check.run({ readAutoUpgrade: () => 'host' });
  assert.equal(check.requests.length, 1);
  assert.equal(check.readState().example.autoStarted, '1.1.0');
});

test('the daily check skips a component that is switching and tries again on the next check', async t => {
  const check = fixture(t, { readAutoUpgrade: () => 'host' });
  await check.run({
    requestHost: () => { throw Object.assign(new Error(), { code: 'operation_in_progress' }); },
  });
  assert.equal(check.reminders.length, 1);
  assert.doesNotMatch(check.reminders[0], /example/);
  assert.equal(check.readState().example, undefined);

  await check.run();
  assert.equal(check.requests.length, 1);
  assert.equal(check.readState().example.autoStarted, '1.1.0');
});

test('sandbox rate limits preserve the reminder and allow a later attempt', async t => {
  const check = fixture(t, { readAutoUpgrade: () => 'sandbox' });
  await check.run({ requestSandbox: () => ({ status: 429, code: 'UPGRADE_LIMIT' }) });
  assert.match(check.reminders[0], /example 1\.0\.0 → 1\.1\.0/);
  assert.deepEqual(check.readState().example, { notified: '1.1.0' });
  await check.run();
  assert.equal(check.requests.length, 1);
  assert.equal(check.reminders.length, 1);
  assert.deepEqual(check.readState().example, {
    notified: '1.1.0', autoStarted: '1.1.0', autoStartedAt: initialTime,
  });
});

test('fresh daily checks reuse the persisted version and retry only for a newer version', async t => {
  const check = fixture(t, { readAutoUpgrade: () => 'host' });
  await check.run();
  const restarted = fixture(t, { noticesFile: check.noticesFile, readAutoUpgrade: () => 'host' });
  await restarted.run();
  assert.deepEqual(restarted.requests, []);
  assert.deepEqual(restarted.reminders, []);
  restarted.setLatest('1.2.0');
  await restarted.run();
  assert.equal(restarted.requests.length, 1);
  assert.equal(restarted.reminders.length, 1);
  assert.match(restarted.reminders[0], /zylos-core 1\.0\.0 → 1\.2\.0/);
  assert.equal(restarted.readState().example.autoStarted, '1.2.0');
});

test('a version is marked notified only after a combined reminder is successfully queued', async t => {
  const check = fixture(t);
  await check.run({ enqueue: () => ({ ok: false, output: 'unavailable' }) });
  assert.deepEqual(check.readState(), {});
  await check.run();
  assert.equal(check.reminders.length, 1);
  assert.match(check.reminders[0], /zylos-core.*example/);
  await check.run();
  assert.equal(check.reminders.length, 1);
  check.setLatest('1.2.0');
  await check.run();
  assert.equal(check.reminders.length, 2);
  assert.deepEqual(check.readState(), {
    example: { notified: '1.2.0' }, 'zylos-core': { notified: '1.2.0' },
  });
});

test('a corrupt notice state is logged, treated as empty and preserved', async t => {
  const check = fixture(t, { readAutoUpgrade: () => 'host' });
  const corrupt = '{"components":{"example":{"autoStarted":123}}}';
  fs.writeFileSync(check.noticesFile, corrupt);
  await check.run();
  assert.equal(fs.readFileSync(check.noticesFile, 'utf8'), corrupt);
  assert.equal(check.requests.length, 1);
  assert.equal(check.reminders.length, 1);
  assert.match(check.logs.join('\n'), /failed to read notice state/);
});
