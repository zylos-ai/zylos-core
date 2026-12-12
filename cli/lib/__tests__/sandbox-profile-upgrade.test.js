import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defaultProfile, validateProfile } from '../../../skills/dashboard/public/js/wb/sandbox-profile.js';
import { readComponentProfile, validateComponentProfile } from '../sandbox/profile.js';
import { updateSandboxProfile } from '../sandbox/profile-control.js';
import { repairComponentProfiles } from '../sandbox/profile-upgrade.js';
import { dashboardRequestDecision } from '../sandbox/dashboard-policy.js';
import { allows } from '../sandbox/policy.js';

test('Core and Dashboard enforce the same profile schema', () => {
  const valid = defaultProfile('example');
  assert.deepEqual(validateComponentProfile(valid), validateProfile(valid));
  for (const changes of [
    { dashboardApi: [{ action: 'unknown.read' }] },
    { dashboardApi: [{ action: 'terminal.control' }] },
    { dashboardApi: [{ action: 'groups.read' }] },
    { dashboardApi: [{ action: 'groups.read', scope: { channel: 'another' } }] },
    { dashboardApi: [{ action: 'groups.read', scope: { channel: '*' } }] },
    { dashboardApi: [...valid.dashboardApi, ...valid.dashboardApi] },
    { env: { allowNames: ['TOKEN', 'TOKEN'] } },
    { enabled: 0 },
  ]) {
    const profile = { ...valid, ...changes };
    assert.throws(() => validateProfile(profile));
    assert.throws(() => validateComponentProfile(profile), { code: 'INVALID_SANDBOX_PROFILE' });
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
  const kept = [{ action: 'groups.counts' }, { action: 'groups.read', scope: { channel: 'example' } }];
  fs.writeFileSync(file, JSON.stringify({ ...defaultProfile('example'), enabled: true, dashboardApi: [
    ...kept, kept[0], { action: 'foo.bar' }, { action: 'groups.read' },
    { action: 'stream.read' },
    { action: 'schedules.read', scope: { channel: 'different' } },
    { action: 'groups.read', scope: { channel: '*' } },
    { action: 'schedules.read', scope: { channel: 'invalid channel' } },
    { action: 'groups.counts', scope: { channel: 'example' } },
  ] }));
  fs.writeFileSync(broken, '{');
  fs.writeFileSync(orphan, JSON.stringify({ ...defaultProfile('orphan'), dashboardApi: [{ action: 'stream.read' }] }));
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
  assert.equal(logs.filter(message => message.includes('removed dashboardApi')).length, 9);
  await assert.rejects(updateSandboxProfile(root, 'example', { dashboardApi: [{ action: 'groups.read' }] }),
    { code: 'INVALID_SANDBOX_PROFILE' });
  assert.equal(fs.statSync(file).ino, inode);
  await assert.rejects(updateSandboxProfile(root, 'missing', { enabled: true }), /Component is not installed/);
});
