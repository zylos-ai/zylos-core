import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { configCommand } from '../config.js';

test('the operational alert switch stores booleans and rejects invalid values without writing', async t => {
  const root = process.env.ZYLOS_DIR;
  const liveHome = os.userInfo().homedir;
  assert.ok(root && root !== liveHome && !root.startsWith(liveHome + path.sep));
  const testRoot = fs.realpathSync(root);
  assert.ok(testRoot !== liveHome && !testRoot.startsWith(liveHome + path.sep));
  const config = path.join(testRoot, '.zylos', 'config.json');
  fs.mkdirSync(path.dirname(config), { recursive: true });
  fs.writeFileSync(config, '{}\n');

  const key = 'ops_alerts_to_target';
  for (const value of ['true', 'false']) {
    await configCommand(['set', key, value]);
    const previous = fs.readFileSync(config, 'utf8');
    assert.equal(JSON.parse(previous)[key], value === 'true');

    const output = t.mock.method(console, 'log', () => {});
    try {
      await configCommand(['get', key]);
      assert.deepEqual(output.mock.calls.map(call => call.arguments), [[value === 'true']]);
    } finally {
      output.mock.restore();
    }

    for (const invalid of ['TRUE', '"true"', '1', '']) {
      await assert.rejects(configCommand(['set', key, invalid]), { code: 'CONFIG_VALUE_INVALID' });
      assert.equal(fs.readFileSync(config, 'utf8'), previous);
    }
  }

  await configCommand(['unset', key]);
  assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(config, 'utf8')), key), false);
});
