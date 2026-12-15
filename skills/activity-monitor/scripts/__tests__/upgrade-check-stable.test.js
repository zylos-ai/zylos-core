import assert from 'node:assert/strict';
import { test } from 'node:test';
import { upgradeCheckFixture } from './helpers/upgrade-check-fixture.js';

const mirror = 'https://mirror.test/api';
const official = 'https://api.github.com';
const tagsUrl = (base, repo) => `${base}/repos/zylos-ai/${repo}/tags?per_page=100`;
const core = base => tagsUrl(base, 'zylos-core');
const pages = base => tagsUrl(base, 'zylos-pages');
const components = { pages: { repo: 'zylos-ai/zylos-pages', version: '1.0.0' } };
const tags = (...names) => ({ body: names.map(name => ({ name })) });
const mirrorRoutes = { [core(mirror)]: tags('v0.9.3'), [pages(mirror)]: tags('v1.1.0') };
const urls = fixture => fixture.calls().map(call => call.url);
function check(fixture, args) {
  const run = fixture.run(args);
  assert.ifError(run.error);
  assert.equal(run.status, 0, run.stderr);
  return fixture.result();
}

// Covers upgrade-check routing, stable tag selection, retry, and failure results through the real script. Run for changes to these paths or their shared helpers and skip for unrelated installer changes.
for (const [label, source] of [['routes via the environment-selected upstream', 'env'],
  ['routes via saved upstream settings', 'saved']]) {
  test(label, t => {
    const fixture = upgradeCheckFixture(t, { routes: mirrorRoutes, components, source });
    const result = check(fixture);
    assert.deepEqual(result.failed, [], JSON.stringify(fixture.gitCalls()));
    assert.equal(result.core.latest, '0.9.3');
    assert.equal(result.components.pages.latest, '1.1.0');
    assert.deepEqual(urls(fixture), [core(mirror), pages(mirror)]);
    assert.deepEqual(fixture.gitCalls(), []);
  });
}

test('forwards a token only to explicitly trusted hosts, including across redirects', t => {
  const token = 'fixture-token';
  const redirect = 'https://other.test/tags';
  const routes = {
    [core(mirror)]: { status: 302, location: redirect },
    [redirect]: tags('v0.9.3'),
    [pages(mirror)]: tags('v1.1.0'),
  };
  for (const trusted of [false, true]) {
    const fixture = upgradeCheckFixture(t, {
      routes, source: 'env', components,
      env: { GH_TOKEN: token, ...(trusted ? { ZYLOS_UPSTREAM_TRUST_HOSTS: 'mirror.test' } : {}) },
    });
    const result = check(fixture);
    assert.deepEqual(result.failed, []);
    assert.equal(result.core.latest, '0.9.3');
    assert.equal(result.components.pages.latest, '1.1.0');
    assert.deepEqual(urls(fixture), [core(mirror), redirect, pages(mirror)]);
    for (const { url, args, input } of fixture.calls()) {
      assert.ok(!args.join(' ').includes(token));
      assert.equal(input, trusted && url !== redirect ? `Authorization: Bearer ${token}\n` : '');
    }
  }
});

test('uses the default GitHub API, scans Core majors and limits component lookup to page one', t => {
  const fixture = upgradeCheckFixture(t, {
    current: 'v0.9.2',
    components,
    routes: {
      [core(official)]: tags(...Array.from({ length: 100 }, (_, index) => `v1.0.${index}`)),
      [core(official) + '&page=2']: tags('v0.9.11-beta.1', 'v0.9.4', '0.9.10'),
      [pages(official)]: tags('v1.2.0', ...Array.from({ length: 99 }, (_, index) => `1.1.${index}`)),
    },
  });
  const result = check(fixture);
  assert.deepEqual(result.failed, []);
  assert.deepEqual(result.core, { current: 'v0.9.2', latest: '0.9.10', updateAvailable: true });
  assert.equal(result.components.pages.latest, '1.2.0');
  assert.deepEqual(urls(fixture), [core(official), core(official) + '&page=2', pages(official)]);
  assert.deepEqual(fixture.gitCalls(), []);
});

test('empty and prerelease-only tag lists succeed while a network error still fails', t => {
  const lark = tagsUrl(official, 'zylos-lark');
  const empty = tagsUrl(official, 'zylos-empty');
  const fixture = upgradeCheckFixture(t, {
    routes: {
      [core(official)]: tags('v1.0.0', 'v0.9.3-beta.1', 'v0.9.2'),
      [pages(official)]: tags('v1.1.0-beta.1'), [empty]: tags(), [lark]: { exitCode: 7 },
    },
    components: {
      ...components,
      empty: { repo: 'zylos-ai/zylos-empty', version: '1.0.0' },
      lark: { repo: 'zylos-ai/zylos-lark', version: '1.0.0' },
      local: { repo: null, version: '1.0.0' },
    },
  });
  const result = check(fixture, []);
  assert.deepEqual(result.core, { current: '0.9.2', latest: '0.9.2', updateAvailable: false });
  assert.deepEqual(result.failed, ['lark']);
  assert.deepEqual(result.components, {
    pages: { current: '1.0.0', latest: null, updateAvailable: false },
    empty: { current: '1.0.0', latest: null, updateAvailable: false },
  });
  assert.doesNotMatch(fixture.log(), /up to date/);
  assert.match(fixture.log(), /3 checked successfully, 1 failed, 1 skipped\. no updates found among successful checks/);
  assert.equal(fixture.notified(), false);

  const noCoreMatch = upgradeCheckFixture(t, { routes: { [core(official)]: tags('v1.0.0', 'v0.9.3-beta.1') } });
  assert.deepEqual(check(noCoreMatch).core, { current: '0.9.2', latest: null, updateAvailable: false });
  assert.deepEqual(noCoreMatch.result().failed, []);
});

test('a component registry read failure counts in the summary without a component name', t => {
  const fixture = upgradeCheckFixture(t, { routes: { [core(official)]: tags('v0.9.2') }, components: null });
  const result = check(fixture);
  assert.deepEqual(result.failed, []);
  assert.doesNotMatch(fixture.log(), /up to date/);
  assert.match(fixture.log(), /1 checked successfully, 1 failed, 0 skipped\. no updates found among successful checks/);
});

test('Git tag installs share the reminder path, failed lookups are recorded and branches are skipped', t => {
  const source = (name, refType) => ({ type: 'git', url: `https://git.example.test/team/${name}.git`, refType });
  const tagged = source('tagged', 'tag');
  const broken = source('broken', 'tag');
  const fixture = upgradeCheckFixture(t, {
    routes: { [core(official)]: tags('v0.9.2') },
    gitTags: { [tagged.url]: ['v1.2.0-beta.1', 'v1.0.0', 'v1.1.0'] },
    components: {
      broken: { repo: null, version: '1.0.0', source: broken },
      tagged: { repo: null, version: '1.0.0', source: tagged },
      branch: { repo: null, version: '1.0.0', source: source('branch', 'branch') },
      local: { repo: null, version: '1.0.0' },
      unversioned: { repo: 'zylos-ai/zylos-unknown' },
    },
  });
  const result = check(fixture, []);
  assert.deepEqual(result.failed, ['broken']);
  assert.deepEqual(result.components, { tagged: { current: '1.0.0', latest: '1.1.0', updateAvailable: true } });
  assert.deepEqual(result.skipped, [
    { name: 'branch', reason: 'branch' },
    { name: 'local', reason: 'missing-repository' },
    { name: 'unversioned', reason: 'missing-version' },
  ]);
  const lookups = fixture.gitCalls().filter(args => args[0] === 'ls-remote');
  assert.deepEqual(lookups, [broken.url, tagged.url].map(url => ['ls-remote', '--tags', '--refs', '--', url]));
  assert.deepEqual(urls(fixture), [core(official)]);
  assert.match(fixture.notice()[2], /tagged 1\.0\.0 → 1\.1\.0/);
});

test('isolates a component HTTP failure and keeps checking subsequent repositories', t => {
  const lark = tagsUrl(mirror, 'zylos-lark');
  const fixture = upgradeCheckFixture(t, {
    routes: { ...mirrorRoutes, [lark]: { status: 500 } },
    components: { lark: { repo: 'zylos-ai/zylos-lark', version: '1.0.0' }, ...components },
    source: 'env',
  });
  const result = check(fixture);
  assert.deepEqual(result.failed, ['lark']);
  assert.equal(result.core.latest, '0.9.3');
  assert.equal(result.components.pages.latest, '1.1.0');
  assert.deepEqual(Object.keys(result.components), ['pages']);
  assert.match(fixture.log(), /Upgrade check: failed to fetch lark tag \([^\n]*returned error: 500\)/);
  assert.deepEqual(urls(fixture), [core(mirror), lark, pages(mirror)]);
});

test('an unavailable upstream profile writes failures for all eligible repositories without fallback', t => {
  const profile = 'https://config.test/profile.json';
  const fixture = upgradeCheckFixture(t, {
    routes: { [profile]: { status: 500 } },
    components: { ...components, skipped: { version: '1.0.0' } },
    env: { ZYLOS_UPSTREAM_CONFIG: profile },
  });
  const result = check(fixture);
  assert.deepEqual(result.failed, ['zylos-core', 'pages']);
  assert.equal(result.core, null);
  assert.deepEqual(result.components, {});
  assert.match(fixture.log(), /Upgrade check: upstream unavailable \(Upstream refresh failed/);
  assert.deepEqual(urls(fixture), [profile]);
  assert.deepEqual(fixture.gitCalls(), []);
});

test('rate limits fail immediately by default and honor an explicit retry delay', t => {
  const routes = { [core(mirror)]: { status: 403 }, [pages(mirror)]: { status: 403 } };
  const fixture = upgradeCheckFixture(t, { routes, source: 'env', components });
  // The fixture timeout is shorter than the shared helper's first default retry delay.
  assert.deepEqual(check(fixture).failed, ['zylos-core', 'pages']);
  assert.deepEqual(urls(fixture), [core(mirror), pages(mirror)]);

  const withRetry = upgradeCheckFixture(t, { routes, source: 'env', components, env: { ZYLOS_GH_RETRY_DELAY_MS: '0' } });
  assert.deepEqual(check(withRetry).failed, ['zylos-core', 'pages']);
  assert.deepEqual(urls(withRetry), [core(mirror), core(mirror), pages(mirror), pages(mirror)]);
});
