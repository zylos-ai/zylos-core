import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { configureTimezone, validateInitOptions } from '../../commands/init.js';
import { ZYLOS_DIR } from '../config.js';

const zoneTabPath = new URL('./fixtures/zone1970.tab', import.meta.url);
const missingTable = path.join(ZYLOS_DIR, 'missing-zone1970.tab');
const envFile = path.join(ZYLOS_DIR, '.env');

test('init validates explicit choices against the host table when readable', () => {
  const options = { zoneTabPath };
  assert.match(validateInitOptions({ timezone: 'Europe/Stockholm' }, options), /Invalid timezone/);
  assert.match(validateInitOptions({ timezone: 'Etc/Future_City' }, options), /Invalid timezone/);
  for (const timezone of ['Asia/Shanghai', 'Europe/Berlin', 'UTC']) {
    assert.equal(validateInitOptions({ timezone }, options), null);
  }
  assert.equal(validateInitOptions({ timezone: 'Europe/Stockholm' }, { zoneTabPath: missingTable }), null);
});

test('noninteractive init uses UTC for an out-of-table system zone and preserves existing settings on re-init', async t => {
  const originalTz = process.env.TZ;
  t.after(() => {
    if (originalTz === undefined) delete process.env.TZ;
    else process.env.TZ = originalTz;
  });
  process.env.TZ = 'Europe/Stockholm';
  fs.mkdirSync(ZYLOS_DIR, { recursive: true });
  fs.writeFileSync(envFile, 'TZ=Europe/Stockholm\n');
  await configureTimezone(true, true, null, true, { zoneTabPath });
  assert.equal(fs.readFileSync(envFile, 'utf8'), 'TZ=Europe/Stockholm\n');
  await configureTimezone(true, false, null, true, { zoneTabPath });
  assert.equal(fs.readFileSync(envFile, 'utf8'), 'TZ=UTC\n');
  await configureTimezone(true, false, null, true, { zoneTabPath: missingTable });
  assert.equal(fs.readFileSync(envFile, 'utf8'), 'TZ=Europe/Stockholm\n');
});
