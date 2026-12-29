import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { configCommand } from '../config.js';

test('generic config commands cannot overwrite or unset engine credential defaults', async () => {
  const root = process.env.ZYLOS_DIR;
  const liveHome = os.userInfo().homedir;
  assert.ok(root && root !== liveHome && !root.startsWith(liveHome + path.sep));
  const file = path.join(root, '.zylos', 'config.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const original = '{ "default_credentials": { "codex": "fixture00001" } }\n';
  fs.writeFileSync(file, original);
  for (const value of ['anything', '{}', 'builtin']) {
    await assert.rejects(configCommand(['set', 'default_credentials', value]), {
      code: 'CONFIG_KEY_RESERVED', message: /zylos credential/,
    });
    assert.equal(fs.readFileSync(file, 'utf8'), original);
  }
  await assert.rejects(configCommand(['unset', 'default_credentials']), { code: 'CONFIG_KEY_RESERVED' });
  assert.equal(fs.readFileSync(file, 'utf8'), original);
});
