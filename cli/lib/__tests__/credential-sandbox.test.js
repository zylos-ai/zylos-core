import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { validateMountPath } from '../sandbox/profile-storage.js';

test('sandbox profiles reject mounts covering stored runtime credentials', () => {
  const root = process.env.ZYLOS_DIR;
  const credentials = path.join(root, '.zylos', 'credentials');
  for (const target of [credentials, path.join(credentials, 'x'), path.dirname(credentials)]) {
    assert.throws(() => validateMountPath(target, { root }), { code: 'INVALID_SANDBOX_PROFILE' });
  }
  assert.doesNotThrow(() => validateMountPath(path.join(root, 'workspace'), { root }));
});
