import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { LOG_ROTATE_MODULE } from '../../../../../../cli/lib/pm2-logrotate.js';
import { CORE_SERVICES } from '../catalog.js';

const template = fs.readFileSync(new URL('../../../../../../templates/pm2/ecosystem.config.cjs', import.meta.url), 'utf8');

// Every PM2 process zylos-core runs itself must be listed, or the components page reports it as unowned.
test('core services cover the ecosystem template apps and the PM2 log rotation module', () => {
  const apps = [...template.matchAll(/^\s*name: '([^']+)'/gm)].map(match => match[1]);
  assert.ok(apps.length >= 5, `template app names: ${apps}`);
  assert.deepEqual([...apps, LOG_ROTATE_MODULE].filter(name => !CORE_SERVICES.includes(name)), []);
});
