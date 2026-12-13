import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { readHookMetadata } from '../component-hook-declarations.js';
import { readChannelHookMetadata } from '../../../skills/comm-bridge/scripts/c4-channel-hooks.js';

function writeManifest(t, c4) {
  const skillsDir = fs.mkdtempSync(path.join(process.env.TMPDIR, 'hook-manifest-'));
  t.after(() => fs.rmSync(skillsDir, { recursive: true, force: true }));
  const directory = path.join(skillsDir, 'example');
  fs.mkdirSync(directory);
  fs.writeFileSync(path.join(directory, 'SKILL.md'), `---\nc4: ${JSON.stringify(c4)}\n---\n`);
  return skillsDir;
}

test('unknown C4 keys are ignored by metadata and the channel delivery path', t => {
  const skillsDir = writeManifest(t, { future_key: { flags: true }, delivery: 'stdin' });
  assert.deepEqual(readHookMetadata('example', skillsDir), { delivery: 'stdin' });
  assert.equal(readChannelHookMetadata('example', { skillsDir }).delivery, 'stdin');
});

test('invalid known C4 keys still fail validation', async t => {
  for (const [field, value] of [['delivery', 'file'], ['session_start_shards', 'x'], ['message_deliver', {}]]) {
    await t.test(field, t => {
      const skillsDir = writeManifest(t, { future_key: true, [field]: value });
      assert.throws(() => readChannelHookMetadata('example', { skillsDir }), { code: 'HOOK_INVALID_OUTPUT' });
    });
  }
});
