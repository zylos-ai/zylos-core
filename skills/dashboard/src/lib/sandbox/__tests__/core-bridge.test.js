import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createPm2Control } from '../core-bridge.js';
import { createGatewayClient } from '../gateway.js';

test('gateway restart delegates startup and readiness to Core', async t => {
  const zylosDir = await mkdtemp(path.join(os.tmpdir(), 'dashboard-core-bridge-'));
  t.after(() => rm(zylosDir, { recursive: true, force: true }));
  const core = path.join(zylosDir, 'core');
  const sandbox = path.join(core, 'sandbox');
  await mkdir(sandbox, { recursive: true });
  const control = createPm2Control({
    zylosDir, coreDirectory: () => core,
    execute: () => assert.fail('Gateway restart must be delegated to Core'),
  });

  await writeFile(path.join(core, 'package.json'), '{"type":"module"}');
  await writeFile(path.join(sandbox, 'gateway-lifecycle.js'), `
    export const sandboxGatewayNeeded = () => false;
    export const stopSandboxGatewayIfIdle = () => false;
    export function ensureSandboxGateway(root, options) { return { root, options, status: 200 }; }
  `);
  let ready = false;
  const gateway = createGatewayClient({
    restartProcess: async () => {
      assert.deepEqual(await control.restartGateway(), { root: zylosDir, options: { restart: true }, status: 200 });
      ready = true;
    },
    request: async () => ({ kind: 'response', status: ready ? 200 : 503 }),
  });
  assert.equal(await control.gatewayNeeded(), false);
  assert.deepEqual(await gateway.restart(), { ok: true });
});
