import assert from 'node:assert/strict';
import test from 'node:test';
import { fetchManifestVersion, VersionChecker } from '../version-checker.js';

test('manifest versions use the scheduled source and preserve the last result on failure', async () => {
  const url = 'https://updates.example.test/manifest.json';
  let response = new Response('{"version":"1.5.25"}');
  const checker = new VersionChecker({ sources: { runtime: { source: 'manifest', url } },
    fetchManifest: source => fetchManifestVersion(source, async actual => {
      assert.equal(actual, url);
      return response;
    }) });
  await checker.check();
  assert.equal(checker.getLatest().runtime, '1.5.25');
  assert.deepEqual(checker.unsupportedIds(), []);
  response = new Response('unavailable', { status: 503 });
  await checker.check();
  assert.equal(checker.getLatest().runtime, '1.5.25');
});
