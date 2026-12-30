import { upgradeRestartState } from '../../../test/helpers/upgrade-restart-state.js';
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defaultProfile, validateProfile } from '../../../skills/dashboard/public/js/wb/sandbox-profile.js';
import { previewComponentProfile, readComponentProfile, validateComponentProfile } from '../sandbox/profile.js';
import * as configLock from '../config-lock.js';

let failProfileWrite;
let beforeProfileAdmission;
mock.module('../config-lock.js', { namedExports: {
  ...configLock,
  detectConfigLockCapability: () => {
    beforeProfileAdmission?.();
    return configLock.detectConfigLockCapability();
  },
  updateConfigWithLock: (request, options) => {
    if (failProfileWrite && request.configFile === failProfileWrite.file) {
      failProfileWrite.check();
      throw new Error('Fixture profile write failed');
    }
    return configLock.updateConfigWithLock(request, options);
  },
} });
const { updateSandboxProfile } = await import('../sandbox/profile-control.js');
import { repairComponentProfiles } from '../sandbox/profile-upgrade.js';
import { dashboardRequestDecision } from '../sandbox/dashboard-policy.js';
import { allows } from '../sandbox/policy.js';
import { rebuildCommandEntries } from '../bin-entries.js';

test('pending Core restarts prevent writing a changed profile until cleared', { skip: process.platform !== 'linux' }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'profile-restart-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'sandbox/profiles/components/example.json');
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const original = JSON.stringify(defaultProfile('example'));
  fs.writeFileSync(file, original, { mode: 0o600 });
  const clear = upgradeRestartState(root);
  const update = () => updateSandboxProfile(root, 'example', { autoUpgrade: true }, {
    needed: async () => false,
    health: async () => ({ status: 503 }),
  });
  await assert.rejects(update(), { code: 'UPGRADE_IN_PROGRESS', phase: 'restart', waiting: 2 });
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  clear();
  assert.equal((await update()).profile.autoUpgrade, true);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).autoUpgrade, true);
});

for (const coreUpgradeAlreadyActive of [true, false]) {
  const timing = coreUpgradeAlreadyActive ? 'before profile admission' : 'after the first admission check';
  test('profile update refuses a Core upgrade that starts ' + timing, { skip: process.platform !== 'linux' }, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'profile-admission-'));
    t.after(() => {
      beforeProfileAdmission = undefined;
      fs.rmSync(root, { recursive: true, force: true });
    });
    const file = path.join(root, 'sandbox/profiles/components/example.json');
    const marker = path.join(root, '.zylos/upgrade/active.json');
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(defaultProfile('example')), { mode: 0o600 });
    const before = fs.readFileSync(file);
    const startCoreUpgrade = () => fs.writeFileSync(marker, '{}');
    if (coreUpgradeAlreadyActive) startCoreUpgrade();
    else beforeProfileAdmission = startCoreUpgrade;

    await assert.rejects(updateSandboxProfile(root, 'example', { autoUpgrade: true }, {
      needed: async () => false,
      health: async () => ({ status: 503 }),
    }), { code: 'UPGRADE_IN_PROGRESS', phase: 'install' });
    assert.deepEqual(fs.readFileSync(file), before);
    const lock = path.join(root, 'sandbox/admission/example.lock');
    assert.equal(fs.existsSync(lock), !coreUpgradeAlreadyActive);
  });
}

test('Core and Dashboard enforce the same profile schema', () => {
  const valid = defaultProfile('example');
  assert.deepEqual(validateComponentProfile(valid), validateProfile(valid));
  for (const changes of [
    { dashboardApi: [{ action: 'unknown.read' }] },
    { dashboardApi: [{ action: 'terminal.control' }] },
    { dashboardApi: [{ action: 'groups.read' }] },
    { dashboardApi: [{ action: 'groups.read', scope: { channel: 'another' } }] },
    { dashboardApi: [{ action: 'usage.read', scope: { channel: '*' } }] },
    { messaging: { outboundChannels: ['*'] } },
    { name: '*' },
    { dashboardApi: [...valid.dashboardApi, ...valid.dashboardApi] },
    { env: { allowNames: ['TOKEN', 'TOKEN'] } },
    { enabled: 0 },
  ]) {
    const profile = { ...valid, ...changes };
    assert.throws(() => validateProfile(profile));
    assert.throws(() => validateComponentProfile(profile), { code: 'INVALID_SANDBOX_PROFILE' });
  }
});

test('owners may grant all channels, but a skill can request its own channel only', () => {
  for (const action of ['groups.read', 'groups.control', 'schedules.read']) {
    const wildcard = { action, scope: { channel: '*' } };
    const valid = { ...defaultProfile('example'), dashboardApi: [wildcard] };
    assert.deepEqual(validateComponentProfile(valid), validateProfile(valid));
    const skill = { frontmatter: { sandbox: { dashboard_api: [
      wildcard, { action, scope: { channel: 'other' } }, { action, scope: 'own_channel' },
    ] } } };
    const preview = previewComponentProfile('/unused', 'example', '/unused', skill);
    assert.deepEqual(preview.profile.dashboardApi, [{ action: 'instance.read' }]);
    assert.deepEqual(preview.dashboardApi.filter(entry => entry.requested), [
      { action, scope: { channel: 'example' }, selected: false, requested: true },
    ]);
  }
});

test('upgrade repairs only ineffective or repeated grants and leaves malformed files untouched', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'profile-upgrade-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = path.join(root, 'sandbox/profiles/components');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, 'example.json');
  const broken = path.join(directory, 'broken.json');
  const orphan = path.join(directory, 'orphan.json');
  const kept = [{ action: 'groups.counts' }, { action: 'groups.read', scope: { channel: 'example' } },
    { action: 'groups.read', scope: { channel: '*' } }];
  fs.writeFileSync(file, JSON.stringify({ ...defaultProfile('example'), enabled: true, dashboardApi: [
    ...kept, kept[0], { action: 'foo.bar' }, { action: 'groups.read' },
    { action: 'stream.read' },
    { action: 'schedules.read', scope: { channel: 'different' } },
    { action: 'groups.read', scope: { channel: '**' } },
    { action: 'schedules.read', scope: { channel: 'invalid channel' } },
    { action: 'groups.counts', scope: { channel: 'example' } },
  ] }), { mode: 0o600 });
  fs.writeFileSync(broken, '{', { mode: 0o600 });
  fs.writeFileSync(orphan, JSON.stringify({ ...defaultProfile('orphan'), dashboardApi: [{ action: 'stream.read' }] }), { mode: 0o600 });
  const notices = [], logs = [];
  const options = { log: message => logs.push(message), notice: message => notices.push(message) };
  await repairComponentProfiles(root, options);
  const repaired = readComponentProfile(root, 'example');
  assert.deepEqual(repaired.dashboardApi, kept);
  const { grant } = dashboardRequestDecision('GET', '/api/stream', 'example');
  assert.equal(allows(repaired, grant), true);
  assert.equal(allows({ ...repaired, dashboardApi: [kept[1]] }, grant), false);
  assert.deepEqual(readComponentProfile(root, 'orphan').dashboardApi, []);
  assert.equal(logs.filter(message => message.includes('removed dashboardApi')).length, 9);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /broken.*parse/);
  assert.match(notices[0], /Fix sandbox\/profiles\/components\/broken\.json/);
  assert.equal(fs.readFileSync(broken, 'utf8'), '{');
  const inode = fs.statSync(file).ino;
  await repairComponentProfiles(root, options);
  assert.equal(fs.statSync(file).ino, inode);
  assert.deepEqual(readComponentProfile(root, 'example').dashboardApi, kept);
  assert.equal(logs.filter(message => message.includes('removed dashboardApi')).length, 9);
  await assert.rejects(updateSandboxProfile(root, 'example', { dashboardApi: [{ action: 'groups.read' }] }),
    { code: 'INVALID_SANDBOX_PROFILE' });
  assert.equal(fs.statSync(file).ino, inode);
  await assert.rejects(updateSandboxProfile(root, 'missing', { enabled: true }), /Component is not installed/);
});

test('a failed mode change leaves the profile, registration and command entry untouched', { skip: process.platform !== 'linux' }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'profile-write-'));
  t.after(() => { failProfileWrite = undefined; fs.rmSync(root, { recursive: true, force: true }); });
  const file = path.join(root, 'sandbox/profiles/components/example.json');
  const registry = path.join(root, '.zylos/components.json');
  const skillDir = path.join(root, '.claude/skills/example');
  const entry = path.join(root, 'bin/example-cli');
  for (const directory of [path.dirname(file), path.dirname(registry), skillDir]) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  }
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: example\nbin: {example-cli: cli.js}\n---\n');
  fs.writeFileSync(path.join(skillDir, 'cli.js'), '');
  const registration = JSON.stringify({ example: { skillDir, commandBins: { 'example-cli': 'cli.js' } } });
  fs.writeFileSync(registry, registration);
  const profile = { ...defaultProfile('example'), enabled: true };
  fs.writeFileSync(file, JSON.stringify(profile), { mode: 0o600 });
  rebuildCommandEntries(root);
  const contents = fs.readFileSync(entry, 'utf8');
  const entryInode = fs.statSync(entry).ino;
  const assertEntryAndRegistration = () => {
    assert.equal(fs.readFileSync(registry, 'utf8'), registration);
    assert.equal(fs.readFileSync(entry, 'utf8'), contents);
    assert.equal(fs.statSync(entry).ino, entryInode);
  };

  failProfileWrite = { file, check: assertEntryAndRegistration };
  await assert.rejects(updateSandboxProfile(root, 'example', { enabled: false }), /Fixture profile write failed/);
  assert.deepEqual(readComponentProfile(root, 'example'), profile);
  assertEntryAndRegistration();
});

test('upgrade directs owners to Dashboard only for rejected mounts', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'profile-mount-upgrade-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = path.join(root, 'sandbox/profiles/components');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const profileWithMount = (name, field, mounts) => {
    const profile = defaultProfile(name);
    profile.enabled = true;
    profile.mount[field] = mounts;
    return JSON.stringify(profile);
  };
  const cases = {
    credentials: profileWithMount('credentials', 'extraReadOnly', [path.join(root, '.env')]),
    control: profileWithMount('control', 'extraReadOnly', [path.join(root, 'activity-monitor')]),
    readonly: profileWithMount('readonly', 'extraReadWrite', [path.join(root, 'data')]),
    malformed: '{',
    format: JSON.stringify({ ...defaultProfile('format'), schemaVersion: 99 }),
    overlap: profileWithMount('overlap', 'extraReadOnly', [path.join(root, 'data'), path.join(root, 'data/subdir')]),
  };
  for (const [name, original] of Object.entries(cases)) {
    fs.writeFileSync(path.join(directory, name + '.json'), original, { mode: 0o600 });
  }
  const notices = [];
  await repairComponentProfiles(root, { log: () => {}, notice: message => notices.push(message) });
  assert.equal(notices.length, Object.keys(cases).length);
  for (const [name, original] of Object.entries(cases)) {
    const notice = notices.find(message => message.startsWith(`Sandbox profile for ${name} needs review:`));
    assert.ok(notice, name);
    if (['credentials', 'control', 'readonly'].includes(name)) {
      assert.match(notice, /Remove the mount in Dashboard sandbox settings, save the profile, and restart the component/);
    } else {
      assert.ok(notice.includes(`Fix sandbox/profiles/components/${name}.json`), notice);
    }
    assert.equal(fs.readFileSync(path.join(directory, name + '.json'), 'utf8'), original);
  }
});
