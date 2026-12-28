import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createCoreSandbox, createPm2Control } from '../core-bridge.js';
import { createGatewayClient } from '../gateway.js';

test('admission blocks an upgrade that starts before the component lock is acquired', async t => {
  const zylosDir = await mkdtemp(path.join(os.tmpdir(), 'dashboard-core-bridge-'));
  t.after(() => rm(zylosDir, { recursive: true, force: true }));
  const marker = path.join(zylosDir, '.zylos/upgrade/active.json');
  await mkdir(path.dirname(marker), { recursive: true });

  const core = new URL('../../../../../../cli/lib/', import.meta.url);
  const admissionModule = new URL('sandbox/admission.js', core);
  const { assertComponentAdmission } = await import(admissionModule.href);
  const acquireLock = t.mock.fn((root, name, operation) => {
    assert.equal(root, zylosDir);
    assert.equal(name, 'pages');
    writeFileSync(marker, '{}');
    return operation();
  });
  t.mock.module(admissionModule, {
    namedExports: { assertComponentAdmission, withComponentAdmission: acquireLock },
  });

  const sandbox = createCoreSandbox({ zylosDir, coreDirectory: () => core.pathname });
  await assert.rejects(sandbox.withAdmission('pages', () => assert.fail('Operation began during a Core upgrade')), {
    code: 'UPGRADE_IN_PROGRESS', phase: 'install',
  });
  assert.equal(acquireLock.mock.callCount(), 1);
});

test('the unassignment subprocess preserves restart details from the check under lock', { skip: process.platform !== 'linux' }, async t => {
  const zylosDir = await mkdtemp(path.join(os.tmpdir(), 'dashboard-core-bridge-'));
  t.after(() => rm(zylosDir, { recursive: true, force: true }));
  const core = new URL('../../../../../../cli/lib/', import.meta.url);
  const admission = new URL('sandbox/admission.js', core);
  const fixture = new URL('../../../../../../test/helpers/upgrade-restart-state.js', import.meta.url);
  const run = promisify(execFile);
  const sandbox = createCoreSandbox({
    zylosDir, coreDirectory: () => core.pathname,
    execute(executable, args, options) {
      const script = `
        import { mock } from 'node:test';
        import { upgradeRestartState } from ${JSON.stringify(fixture.href)};
        const admission = await import(${JSON.stringify(admission.href)});
        mock.module(${JSON.stringify(admission.href)}, { namedExports: {
          ...admission,
          withComponentAdmission(root, name, operation) {
            return admission.withComponentAdmission(root, name, () => {
              upgradeRestartState(root);
              return operation();
            });
          },
        } });
      `;
      const [moduleFlag, evalFlag, source, ...rest] = args;
      return run(executable, ['--experimental-test-module-mocks', moduleFlag, evalFlag, script + source, ...rest], options);
    },
  });
  await assert.rejects(sandbox.updateSandboxProfile('pages', { enabled: false }), {
    code: 'UPGRADE_IN_PROGRESS', phase: 'restart', waiting: 2,
  });
});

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
