import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { configCommand } from '../config.js';

test('runtime concurrency accepts positive decimal integers and can be reset', async () => {
  const root = process.env.ZYLOS_DIR;
  const liveHome = os.userInfo().homedir;
  assert.ok(root && !root.startsWith(liveHome + path.sep) && root !== liveHome);
  const config = path.join(root, '.zylos', 'config.json');
  fs.mkdirSync(path.dirname(config), { recursive: true });
  fs.writeFileSync(config, '{}\n');
  const key = 'infer_runtime_concurrency';
  for (const input of ['0', '-1', '1.5', '1e3', 'abc', '9007199254740993']) {
    await assert.rejects(configCommand(['set', key, input]), { code: 'CONFIG_VALUE_INVALID' });
    assert.equal(fs.readFileSync(config, 'utf8'), '{}\n');
  }
  await configCommand(['set', key, '20']);
  assert.equal(JSON.parse(fs.readFileSync(config, 'utf8'))[key], 20);
  await configCommand(['unset', key]);
  assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(config, 'utf8')), key), false);
});
