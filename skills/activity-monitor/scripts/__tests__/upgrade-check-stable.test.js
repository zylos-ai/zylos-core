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

test('prerelease-only updates do not notify and no stable match keeps the existing result semantics', t => {
  const fixture = upgradeCheckFixture(t, {
    routes: { [core(official)]: tags('v1.0.0', 'v0.9.3-beta.1', 'v0.9.2'), [pages(official)]: tags('v1.1.0-beta.1') },
    components,
  });
  const result = check(fixture, []);
  assert.deepEqual(result.core, { current: '0.9.2', latest: '0.9.2', updateAvailable: false });
  assert.deepEqual(result.failed, ['pages']);
  assert.deepEqual(result.components, {});
  assert.match(fixture.log(), /failed to fetch pages tag \(no semver tags\)/);
  assert.equal(fixture.notified(), false);

  const noCoreMatch = upgradeCheckFixture(t, { routes: { [core(official)]: tags('v1.0.0', 'v0.9.3-beta.1') } });
  assert.deepEqual(check(noCoreMatch).core, { current: '0.9.2', latest: null, updateAvailable: false });
  assert.deepEqual(noCoreMatch.result().failed, []);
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
