import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { launchComponentOperationWorker } from '../cli/lib/sandbox/component-operation-launcher.js';
import { readProcStat } from '../cli/lib/sandbox/run-record.js';

test('the worker leaves the launch caller and receives only the system identity and operation arguments', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'operation-process-'));
  const observation = path.join(root, 'worker-observation.json');
  const preload = fileURLToPath(new URL('./fixtures/component-operation-observer.js', import.meta.url));
  const env = { NODE_OPTIONS: '--import ' + JSON.stringify(preload), ZYLOS_COMPONENT: 'demo',
    ZYLOS_SESSION_GROUP: 'fixture', ZYLOS_RUN_ID: 'fixture', ZYLOS_SYSTEM_SEND: '1' };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  let worker;
  try {
    Object.assign(process.env, env);
    await launchComponentOperationWorker(root, 'demo', 'switch-fixture', AbortSignal.timeout(5_000));
    const deadline = performance.now() + 5_000;
    while (performance.now() < deadline) {
      try { worker = JSON.parse(await fs.readFile(observation, 'utf8')); break; }
      catch (error) {
        if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
        await sleep(25);
      }
    }
    assert.ok(worker);
    assert.notEqual(worker.parent, process.pid);
    assert.equal(worker.pgid, worker.pid);
    assert.equal(worker.sid, worker.pid);
    assert.notEqual(worker.pgid, readProcStat(process.pid).pgid);
    assert.equal(worker.root, root);
    assert.deepEqual(worker.args, ['demo', 'switch-fixture']);
    assert.deepEqual(worker.identityKeys, []);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (worker) {
      const running = () => {
        try { return !['Z', 'X'].includes(readProcStat(worker.pid).state); }
        catch (error) { if (error.code === 'ENOENT') return false; throw error; }
      };
      const deadline = performance.now() + 3_000;
      while (running() && performance.now() < deadline) await sleep(25);
      if (running()) process.kill(worker.pid, 'SIGKILL');
    }
    await fs.rm(root, { recursive: true, force: true });
  }
});
