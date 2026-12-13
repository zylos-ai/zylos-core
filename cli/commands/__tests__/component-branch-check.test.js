import test from 'node:test';
import assert from 'node:assert/strict';
import { failBranchDownload, formatBranchCheckFailure } from '../../lib/branch-check.js';

test('failed branch download replaces the misleading up-to-date result', () => {
  const result = {
    success: false,
    current: '1.0.0',
    latest: undefined,
    hasUpdate: false,
    error: 'version_check_failed',
  };

  failBranchDownload(result, 'HTTP 404');

  assert.equal(result.success, false);
  assert.equal(result.error, 'download_failed');
  assert.equal(result.message, 'HTTP 404');
  assert.equal(result.current, '1.0.0');
  assert.equal(result.hasUpdate, false);
  assert.equal(
    formatBranchCheckFailure('upgrade', 'main', result),
    'upgrade could not be checked against branch main: HTTP 404',
  );
});

test('branch check failure has a useful default when no error detail is available', () => {
  const result = failBranchDownload({}, '');

  assert.equal(result.error, 'download_failed');
  assert.match(
    formatBranchCheckFailure('upgrade', 'fix/test', result),
    /against branch fix\/test: Could not download the requested branch\./,
  );
});
