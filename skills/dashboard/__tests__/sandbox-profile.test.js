import test from 'node:test';
import assert from 'node:assert/strict';
import { dashboardApiRoute, defaultProfile, deniedGrant, validateProfile } from '../public/js/wb/sandbox-profile.js';

test('registered Dashboard API requests map to their grant action', () => {
  const cases = {
    'GET /api/health': 'instance.read', 'GET /api/instance': 'instance.read', 'GET /api/instance/resources': 'instance.read',
    'GET /api/groups': 'groups.read', 'GET /api/groups/counts': 'groups.counts', 'GET /api/groups/activity': 'groups.read',
    'GET /api/groups/telegram': 'groups.read', 'GET /api/groups/telegram/runs': 'groups.read',
    'GET /api/groups/telegram/events': 'groups.read', 'GET /api/groups/telegram/backlog': 'groups.read',
    'GET /api/groups/telegram/usage': 'groups.read',
    'GET /api/usage/summary': 'usage.read', 'GET /api/usage/series': 'usage.read',
    'GET /api/schedules': 'schedules.read', 'GET /api/schedules/42': 'schedules.read', 'GET /api/schedules/42/history': 'schedules.read',
    'GET /api/stream': 'stream.read',
    // Grantable only in single-session mode, where the metrics view is the route; multi-session refusals are not grantable.
    'GET /api/groups/origin': 'groups.counts', 'GET /api/groups/origin/usage': 'groups.read',
    'POST /api/groups/telegram%3Ateam/actions/restart': 'groups.control',
    'POST /api/groups/telegram%3Ateam/actions/chop-chop': 'groups.control',
    'POST /api/groups/telegram%3Ateam/actions/interrupt': 'groups.control',
  };
  for (const [target, action] of Object.entries(cases)) assert.equal(dashboardApiRoute(target), action, target);
});

test('unlisted reads and writes have no grant', () => {
  for (const target of ['GET /api/groups/telegram/messages', 'GET /api/groups/counts/runs', 'POST /api/groups',
    'POST /api/groups/telegram%3Ateam/actions/start', 'PUT /api/groups/telegram%3Ateam/config',
    'GET /api/groups/telegram%3Ateam/actions/restart',
    'PUT /api/schedules/1', 'GET /api/sandbox/components', 'GET /api/keys', 'POST /api/auth/token', 'GET /api/usage',
    'GET /api/instance/', 'GET /api/groups/../keys', 'get /api/health', 'GET  /api/health', 'GET api/health', '', null]) {
    assert.equal(dashboardApiRoute(target), null, String(target));
  }
});

test('Dashboard accepts a public wildcard only as a profile rule', () => {
  const profile = defaultProfile('pages');
  profile.network.allowDomains = ['*'];
  assert.equal(validateProfile(profile).network.allowDomains[0], '*');
  for (const target of ['*', '*.example.com']) {
    assert.equal(deniedGrant({ action: 'network.connect', grantable: true, target }, 'pages'), null);
  }
});

test('aggregate counts can be the only carrier for a Dashboard stream', () => {
  const profile = defaultProfile('pages');
  profile.dashboardApi = [{ action: 'stream.read' }, { action: 'groups.counts' }];
  assert.deepEqual(validateProfile(profile).dashboardApi, profile.dashboardApi);
});

test('channel-scoped group details cannot carry a Dashboard stream', () => {
  const profile = defaultProfile('pages');
  profile.dashboardApi = [{ action: 'stream.read' }, { action: 'groups.read', scope: { channel: 'pages' } }];
  assert.throws(() => validateProfile(profile), { field: 'dashboardApi', code: 'stream_requires_read' });
});

test('denied entries turn into a profile rule only where a grant rule exists', () => {
  const entry = (action, target) => ({ action, target, grantable: true });
  assert.deepEqual(deniedGrant(entry('network.connect', 'API.Example.com'), 'pages'), { field: 'network.allowDomains', value: 'api.example.com' });
  assert.equal(deniedGrant(entry('network.connect', 'api.example.com:443'), 'pages'), null);
  assert.deepEqual(deniedGrant(entry('dashboard.api', 'GET /api/health'), 'pages'),
    { field: 'dashboardApi', value: { action: 'instance.read' }, sensitive: false });
  assert.deepEqual(deniedGrant(entry('dashboard.api', 'GET /api/groups/counts'), 'pages'),
    { field: 'dashboardApi', value: { action: 'groups.counts' }, sensitive: false });
  assert.deepEqual(deniedGrant(entry('dashboard.api', 'GET /api/schedules/report/history'), 'pages'),
    { field: 'dashboardApi', value: { action: 'schedules.read', scope: { channel: 'pages' } }, sensitive: true });
  assert.equal(deniedGrant(entry('dashboard.api', 'GET /api/schedules'), 'Bad Name'), null);
  assert.equal(deniedGrant(entry('messaging.send', 'telegram'), 'pages'), null);
  assert.equal(deniedGrant(entry('control.action', 'groups.restart'), 'pages'), null);
});
