import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { configCommand } from '../config.js';

test('the operational alert switch stores booleans and rejects invalid values without writing', async t => {
  const config = path.join(process.env.ZYLOS_DIR, '.zylos', 'config.json');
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
