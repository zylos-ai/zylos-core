import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalGrants, dashboardApiRoute, defaultProfile, deniedGrant, ProfileError, proxyResolves, repairDashboardGrants, requestedGrants, validateProfile } from '../public/js/wb/sandbox-profile.js';

test('registered Dashboard API requests map to their grant action', () => {
  const cases = {
    'GET /api/health': 'instance.read', 'GET /api/instance': 'instance.read', 'GET /api/instance/resources': 'instance.read',
    'GET /api/groups': 'groups.read', 'GET /api/groups/counts': 'groups.counts', 'GET /api/groups/activity': 'groups.read',
    'GET /api/groups/telegram': 'groups.read', 'GET /api/groups/telegram/runs': 'groups.read',
    'GET /api/groups/telegram/events': 'groups.read', 'GET /api/groups/telegram/backlog': 'groups.read',
    'GET /api/groups/telegram/usage': 'groups.read',
    'GET /api/usage/summary': 'usage.read', 'GET /api/usage/series': 'usage.read',
    'GET /api/schedules': 'schedules.read', 'GET /api/schedules/42': 'schedules.read', 'GET /api/schedules/42/history': 'schedules.read',
    'GET /api/stream': 'instance.read',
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

test('Dashboard accepts a public wildcard in a profile and limits denial grants to specific hosts', () => {
  const profile = defaultProfile('pages');
  profile.network.allowDomains = ['*'];
  assert.equal(validateProfile(profile).network.allowDomains[0], '*');
  for (const target of ['*', '*.example.com']) {
    assert.equal(deniedGrant({ action: 'network.connect', grantable: true, target }, 'pages'), null);
  }
});

test('proxy resolution is an optional owner switch that a component cannot request', () => {
  const profile = defaultProfile('telegram');
  assert.equal(Object.hasOwn(validateProfile(profile).network, 'proxyResolve'), false);
  assert.equal(proxyResolves(validateProfile({ ...profile, network: { allowDomains: ['api.telegram.org'] } }),
    'api.telegram.org'), false);
  for (const value of [true, false]) {
    const network = validateProfile({ ...profile, network: { allowDomains: ['api.telegram.org'], proxyResolve: value } }).network;
    assert.equal(network.proxyResolve, value);
    assert.equal(proxyResolves({ network }, 'api.telegram.org'), value);
  }
  // Only entries other than "*" qualify a name, so "*" never hands arbitrary names to the proxy.
  const network = { allowDomains: ['*', 'API.Telegram.org', '*.example.net'], proxyResolve: true };
  for (const [domain, expected] of [['api.telegram.org', true], ['cdn.example.net', true], ['example.net', false],
    ['localtest.me', false], ['telegram.org', false]]) {
    assert.equal(proxyResolves({ network }, domain), expected, domain);
  }
  assert.equal(proxyResolves({ network: { allowDomains: ['*'], proxyResolve: true } }, 'api.telegram.org'), false);
  for (const value of ['true', 1, null]) {
    assert.throws(() => validateProfile({ ...profile, network: { allowDomains: [], proxyResolve: value } }),
      ProfileError, String(value));
  }
  assert.throws(() => validateProfile({ ...profile, network: { allowDomains: [], other: true } }), ProfileError);
  assert.deepEqual(requestedGrants({ domains: ['api.telegram.org'], proxyResolve: true, network: { proxyResolve: true } },
    'telegram').domains, ['api.telegram.org']);
});

test('legacy stream and terminal control permissions cannot be granted to components', () => {
  const profile = defaultProfile('pages');
  for (const action of ['stream.read', 'terminal.control']) {
    profile.dashboardApi = [{ action }];
    assert.throws(() => validateProfile(profile), { field: 'dashboardApi[0].action', code: 'forbidden_dashboard_api' });
  }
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

test('hosted notice grants store only distinct, exact C4 source names', () => {
  const profile = defaultProfile('pages');
  const source = 'mapped:room';
  const validate = hostedTargets => validateProfile({ ...profile, control: { allowActions: [], hostedTargets } });
  assert.deepEqual(validate([source]).control, { allowActions: [], hostedTargets: [source] });
  assert.deepEqual(validate([]), profile);
  for (const hostedTargets of [['origin'], ['mapped:*'], ['mapped:'], [source, source],
    Array.from({ length: 201 }, (_, index) => `mapped:${index}`)]) {
    assert.throws(() => validate(hostedTargets), /^Error: Invalid sandbox profile field control\.hostedTargets/);
  }
  const refusal = { action: 'c4.control', reasonCode: 'CROSS_CHANNEL_FORBIDDEN', grantable: true, target: source };
  assert.deepEqual(deniedGrant(refusal, 'pages'), { field: 'control.hostedTargets', value: source });
  assert.equal(deniedGrant({ ...refusal, grantable: false }, 'pages'), null);
  assert.equal(deniedGrant({ ...refusal, target: 'c4.control' }, 'pages'), null);
});

test('inference quotas validate on infer.use grants and repair preserves the grant', () => {
  const quota = { rpm: 60, concurrency: 2 };
  const profile = dashboardApi => ({ ...defaultProfile('pages'), dashboardApi });
  const valid = { action: 'infer.use', quota };
  assert.deepEqual(validateProfile(profile([valid])).dashboardApi, [valid]);
  assert.throws(() => validateProfile(profile([{ action: 'stt.use', quota }])), { code: 'unknown_field' });
  for (const bad of [{ rpm: 60 }, { rpm: 0, concurrency: 2 }, { rpm: 600, concurrency: 9 },
    { rpm: 1.5, concurrency: 2 }, { rpm: '60', concurrency: 2 }, { ...quota, extra: true }]) {
    const invalid = profile([{ action: 'infer.use', quota: bad }]);
    assert.throws(() => validateProfile(invalid), ProfileError);
    const repair = repairDashboardGrants(invalid);
    assert.deepEqual(repair.profile.dashboardApi, [{ action: 'infer.use' }]);
    assert.deepEqual(repair.removed, [{ index: 0, action: 'infer.use', reason: 'invalid quota' }]);
  }
});

test('profile repair keeps the grant when its action does not support quotas', () => {
  const profile = defaultProfile('pages');
  profile.dashboardApi.push({ action: 'usage.read', quota: { rpm: 10, concurrency: 1 } });

  const repaired = repairDashboardGrants(profile);
  assert.deepEqual(repaired.profile.dashboardApi, [{ action: 'instance.read' }, { action: 'usage.read' }]);
  assert.deepEqual(repaired.removed, [{ index: 1, action: 'usage.read', reason: 'invalid quota' }]);
});

test('canonical grants preserve the approved inference quota in either order', () => {
  const plain = { action: 'infer.use' };
  const approved = { action: 'infer.use', quota: { rpm: 10, concurrency: 1 } };

  assert.deepEqual(canonicalGrants([plain, approved]), [approved]);
  assert.deepEqual(canonicalGrants([approved, plain]), [approved]);
});

test('a skill can request inference quota without supplying an approved quota grant', () => {
  const asks = (quota, action = 'infer.use') => requestedGrants({ dashboard_api: [{ action, quota }] }, 'pages').dashboardApi;
  const quota = { rpm: 60, concurrency: 2 };
  assert.deepEqual(asks(quota), [{ action: 'infer.use', requestedQuota: quota }]);
  assert.deepEqual(asks({ rpm: 601, concurrency: 2 }), [{ action: 'infer.use' }]);
  assert.deepEqual(asks(quota, 'tts.use'), [{ action: 'tts.use' }]);
});
