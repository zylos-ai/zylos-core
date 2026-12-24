import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { hostComponentGrants, resolveHostComponent } from '../sandbox/host-component.js';
import { previewComponentProfile } from '../sandbox/profile.js';
import { DASHBOARD_API_TIERS } from '../../../skills/dashboard/public/js/wb/sandbox-profile.js';

function fixture(t, components = { openmax: {} }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'host-component-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.zylos'));
  if (components !== null) fs.writeFileSync(path.join(root, '.zylos/components.json'), JSON.stringify(components));
  return root;
}

function writeSkill(root, name, frontmatter) {
  const dir = path.join(root, '.claude/skills', name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\n${frontmatter}---\n`);
  return dir;
}

function writeProfile(root, name, changes = {}) {
  const dir = path.join(root, 'sandbox/profiles/components');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, name + '.json');
  const { profile } = previewComponentProfile(root, name, root, null);
  fs.writeFileSync(file, typeof changes === 'string' ? changes : JSON.stringify({ ...profile, ...changes }), { mode: 0o600 });
  return file;
}

const invalidIdentity = { code: 'COMPONENT_IDENTITY_INVALID' };

test('a caller without a component value has no identity', t => {
  const root = fixture(t);
  for (const value of [undefined, null, '']) assert.equal(resolveHostComponent(value, { root }), null);
});

test('a value that does not name an installed host component is refused, not treated as no identity', t => {
  const root = fixture(t);
  for (const value of [42, ['openmax'], 'Open/Max', '../openmax', 'telegram']) {
    assert.throws(() => resolveHostComponent(value, { root }), invalidIdentity, String(value));
  }
  assert.throws(() => resolveHostComponent('openmax', { root: fixture(t, null) }), invalidIdentity);
  const malformed = fixture(t, null);
  fs.writeFileSync(path.join(malformed, '.zylos/components.json'), '{"openmax":');
  assert.throws(() => resolveHostComponent('openmax', { root: malformed }), invalidIdentity);
  writeProfile(root, 'openmax', { enabled: true });
  assert.throws(() => resolveHostComponent('openmax', { root }), invalidIdentity);
});

test('an installed component without a profile, or with an enabled:false one, is a host component', t => {
  const root = fixture(t, { openmax: {}, pages: { skillDir: '/srv/pages' } });
  assert.deepEqual(resolveHostComponent('openmax', { root }), {
    name: 'openmax', skillDir: path.join(root, '.claude/skills/openmax'), profile: null, profileError: null,
  });
  assert.equal(resolveHostComponent('pages', { root }).skillDir, '/srv/pages');
  writeProfile(root, 'openmax', { autoUpgrade: true });
  const identity = resolveHostComponent('openmax', { root });
  assert.equal(identity.profile.enabled, false);
  assert.equal(identity.profile.autoUpgrade, true);
  assert.equal(identity.profileError, null);
});

test('an unreadable or invalid profile keeps the identity and carries the error', t => {
  const root = fixture(t);
  const file = writeProfile(root, 'openmax', '{"enabled":false');
  const broken = resolveHostComponent('openmax', { root });
  assert.equal(broken.name, 'openmax');
  assert.equal(broken.profile, null);
  assert.equal(broken.profileError.code, 'INVALID_SANDBOX_PROFILE');
  writeProfile(root, 'openmax');
  fs.chmodSync(path.dirname(file), 0o755);
  const exposed = resolveHostComponent('openmax', { root });
  assert.equal(exposed.profile, null);
  assert.equal(exposed.profileError.code, 'INVALID_SANDBOX_PROFILE');
  assert.throws(() => hostComponentGrants(exposed, { root }), { code: 'INVALID_SANDBOX_PROFILE' });
});

test('without a profile the grants are the defaults plus the non-sensitive Dashboard actions SKILL.md requests', t => {
  const root = fixture(t);
  writeSkill(root, 'openmax', 'sandbox:\n  dashboard_api:\n    - groups.counts\n    - usage.read\n    - action: schedules.read\n      scope: own_channel\n');
  assert.deepEqual(hostComponentGrants(resolveHostComponent('openmax', { root }), { root }), {
    dashboardApi: [{ action: 'instance.read' }, { action: 'groups.counts' }, { action: 'usage.read' }],
    autoUpgrade: false,
  });
});

test('a profile supplies its own grants and still gains requested non-sensitive actions without being rewritten', t => {
  const root = fixture(t);
  writeSkill(root, 'openmax', 'sandbox:\n  dashboard_api:\n    - groups.counts\n    - usage.read\n');
  const file = writeProfile(root, 'openmax', {
    autoUpgrade: true,
    dashboardApi: [{ action: 'groups.read', scope: { channel: 'openmax' } }, { action: 'usage.read' }],
  });
  const before = fs.readFileSync(file, 'utf8');
  assert.deepEqual(hostComponentGrants(resolveHostComponent('openmax', { root }), { root }), {
    dashboardApi: [{ action: 'groups.read', scope: { channel: 'openmax' } }, { action: 'usage.read' }, { action: 'groups.counts' }],
    autoUpgrade: true,
  });
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

test('which requested actions are granted follows the Dashboard API tier definitions', t => {
  const root = fixture(t);
  const actions = Object.values(DASHBOARD_API_TIERS).flat();
  const requests = actions.map(({ action, scoped }) => scoped ? `    - action: ${action}\n      scope: own_channel\n` : `    - ${action}\n`);
  writeSkill(root, 'openmax', 'sandbox:\n  dashboard_api:\n' + requests.join(''));
  const granted = hostComponentGrants(resolveHostComponent('openmax', { root }), { root }).dashboardApi.map(grant => grant.action);
  assert.deepEqual(granted.sort(), ['groups.counts', 'infer.use', 'instance.read', 'instance.settings.request', 'stt.use', 'tts.use', 'usage.read']);
  assert.ok(actions.some(entry => entry.sensitive), 'the tier table must contain a sensitive action for this test to mean anything');
});
