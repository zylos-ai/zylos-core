import assert from 'node:assert/strict';
import test from 'node:test';
import { createInstalledVersionReader } from '../installed-versions.js';
import { loadCoreModule } from '../core-modules.js';

const { SUPPORTED_RUNTIMES } = await loadCoreModule('runtime/descriptors.js');

test('a version refresh after an operation probes again after an older in-flight read', async () => {
  const runtime = SUPPORTED_RUNTIMES.at(-1);
  let installed = null;
  let finishOlderProbe;
  const olderProbe = new Promise(resolve => { finishOlderProbe = resolve; });
  const read = createInstalledVersionReader({
    run: async () => ({ stdout: '1.2.3' }),
    probe: async id => {
      if (id !== runtime) return { installed: false };
      const observed = installed;
      if (!observed) await olderProbe;
      return { installed: Boolean(observed), version: observed };
    },
  });

  const beforeInstall = read();
  installed = '2.1.0';
  const afterInstall = read({ fresh: true });
  finishOlderProbe();
  assert.equal((await beforeInstall)[runtime], null);
  assert.equal((await afterInstall)[runtime], installed);
});
