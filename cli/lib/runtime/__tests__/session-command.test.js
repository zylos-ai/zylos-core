import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { runtimeHelp, runtimeHelpAsync, validateLaunchConfig } from '../session-command.js';

function fakeCli(script) {
  const command = path.join(process.env.HOME, 'fake-runtime');
  fs.writeFileSync(command, `#!/bin/sh\n[ "$1" = "--help" ] || exit 2\n${script}\n`, { mode: 0o700 });
  return command;
}

test('help probes accept model flags printed only to stderr', async () => {
  const command = fakeCli('printf "  --model MODEL\\n" >&2');
  const runtime = { id: 'fake', launch: { efforts: ['low'], overrideHelpFlags: ['--model'] } };
  const config = { runtime: runtime.id, mode: 'override', model: 'sample-model', effort: 'low' };

  assert.equal(validateLaunchConfig(runtime, config, runtimeHelp(command)), true);
  assert.equal(validateLaunchConfig(runtime, config, await runtimeHelpAsync(command)), true);
});

test('help probes retain help printed to both streams', async () => {
  const command = fakeCli('printf "Usage: runtime"\nprintf "  --model MODEL\\n" >&2');
  const help = 'Usage: runtime\n  --model MODEL\n';

  assert.equal(runtimeHelp(command), help);
  assert.equal(await runtimeHelpAsync(command), help);
});

test('help probes reject a nonzero exit even when help was printed', async () => {
  const command = fakeCli('printf "  --model MODEL\\n" >&2\nexit 7');
  const failure = { code: 'LAUNCH_FAILED', cause: 'error' };

  assert.throws(() => runtimeHelp(command), failure);
  await assert.rejects(runtimeHelpAsync(command), failure);
});

test('help probes classify timeouts as launch failures', async t => {
  const command = fakeCli('exec sleep 60');
  const failure = { code: 'LAUNCH_FAILED', cause: 'timeout' };
  const spawnSync = childProcess.spawnSync;
  const probe = t.mock.method(childProcess, 'spawnSync', (file, args, options) => {
    assert.equal(options.timeout, 10000);
    assert.equal(options.killSignal, 'SIGKILL');
    return spawnSync(file, args, { ...options, timeout: 30 });
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => runtimeHelp(command), failure);
  } finally {
    probe.mock.restore();
    syncBuiltinESMExports();
  }
  await assert.rejects(runtimeHelpAsync(command, process.env, { timeoutMs: 30 }), failure);
});
