import assert from 'node:assert/strict';
import { test } from 'node:test';
import { upgradeCheckFixture } from './helpers/upgrade-check-fixture.js';

function fixture(t) {
  const components = {
    telegram: { repo: 'zylos-ai/zylos-telegram', version: '0.9.0' },
    pages: { repo: 'zylos-ai/zylos-pages', version: '1.0.0' },
  };
  const repos = ['zylos-ai/zylos-core', ...Object.values(components).map(info => info.repo)];
  const tags = { body: [{ name: 'v1.0.0' }, { name: 'v0.9.3' }] };
  const routes = Object.fromEntries(repos.map(repo => [`https://api.github.com/repos/${repo}/tags?per_page=100`, tags]));
  return upgradeCheckFixture(t, { components, routes });
}

// Boundary: the result file Dashboard reads and the two ways the check runs (the daily run notifies, Dashboard's
// check-only run must not). Run when upgrade-check.js or the result format changes; skip for unrelated monitor work.
test('every upgrade check writes the result file; only the daily run notifies', t => {
  const checkOnly = fixture(t);
  const quiet = checkOnly.run(['--no-notify']);
  assert.ifError(quiet.error);
  assert.equal(quiet.status, 0, quiet.stderr);
  assert.equal(checkOnly.notified(), false);
  const written = checkOnly.result();
  assert.equal(written.version, 1);
  assert.ok(!Number.isNaN(Date.parse(written.checkedAt)));
  assert.deepEqual(written.core, { current: '0.9.2', latest: '0.9.3', updateAvailable: true });
  assert.deepEqual(written.components, {
    telegram: { current: '0.9.0', latest: '1.0.0', updateAvailable: true },
    pages: { current: '1.0.0', latest: '1.0.0', updateAvailable: false },
  });
  assert.deepEqual(written.failed, []);

  const daily = fixture(t);
  const loud = daily.run([]);
  assert.ifError(loud.error);
  assert.equal(loud.status, 0, loud.stderr);
  assert.equal(daily.notified(), true);
  assert.match(daily.notice().at(daily.notice().indexOf('--content') + 1), /When the verified owner next sends a message/);
  assert.deepEqual(daily.result().components, written.components);
});
