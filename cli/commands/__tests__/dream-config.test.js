// CLI integration covers boolean config validation and the manual dream command's
// child launch with a fixture script. Run through scripts/run-node-tests.js with
// isolated HOME and ZYLOS_DIR. Run for dream config or manual command changes.
// Skip for changes confined to the scheduler, model processing, or Dashboard.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { configCommand } from '../config.js';
import { dreamCommand } from '../dream.js';

test('the dream setting validates booleans and leaves manual dreaming available', async () => {
  const root = process.env.ZYLOS_DIR;
  const liveHome = os.userInfo().homedir;
  assert.ok(root && root !== liveHome && !root.startsWith(liveHome + path.sep));
  const testRoot = fs.realpathSync(root);
  assert.ok(testRoot !== liveHome && !testRoot.startsWith(liveHome + path.sep));
  const file = path.join(root, '.zylos', 'config.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{}\n');
  const key = 'memory_dream_enabled';
  await assert.rejects(configCommand(['set', key, 'abc']), { code: 'CONFIG_VALUE_INVALID' });
  assert.equal(fs.readFileSync(file, 'utf8'), '{}\n');
  await configCommand(['set', key, 'true']);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8'))[key], true);
  await configCommand(['set', key, 'false']);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8'))[key], false);

  const script = path.join(root, '.claude', 'skills', 'zylos-memory', 'scripts', 'dream.js');
  const marker = path.join(root, 'manual-dream-started');
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.writeFileSync(script, `import('node:fs').then(fs => fs.writeFileSync(${JSON.stringify(marker)}, process.argv[2]));\n`);
  const previousExitCode = process.exitCode;
  try {
    await dreamCommand([]);
    assert.equal(process.exitCode, 0);
    assert.match(fs.readFileSync(marker, 'utf8'), /^\d{4}-\d{2}-\d{2}$/);
  } finally {
    process.exitCode = previousExitCode;
  }
});
