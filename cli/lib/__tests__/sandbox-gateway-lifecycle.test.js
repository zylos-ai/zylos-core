import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  sandboxGatewayNeeded, stopSandboxGatewayIfIdle,
} from '../sandbox/gateway-lifecycle.js';
import { readBootId, sandboxSocketDir, writeSandboxRun } from '../sandbox/run-record.js';

const linux = { skip: process.platform !== 'linux', timeout: 4000 };
const service = 'sandbox-gateway';

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'gateway-demand-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const calls = [];
  const stop = () => stopSandboxGatewayIfIdle(root, { async runPm2(command, args) {
    assert.equal(command, 'pm2');
    calls.push(args);
    return { stdout: JSON.stringify([{ name: service }]) };
  } });
  return { root, calls, stop };
}

test('the gateway keeps installed sandbox selections and ignores orphaned profiles', linux, async t => {
  const { root } = await fixture(t);
  const profiles = path.join(root, 'sandbox/profiles/components');
  await mkdir(profiles, { recursive: true, mode: 0o700 });
  await writeFile(path.join(profiles, 'example.json'), 'invalid profile', { mode: 0o600 });
  assert.equal(await sandboxGatewayNeeded(root), false);
  await mkdir(path.join(root, '.zylos'));
  await writeFile(path.join(root, '.zylos/components.json'), '{"example":{}}');
  assert.equal(await sandboxGatewayNeeded(root), true);
});

test('pending upgrade journals protect the gateway through recovery', linux, async t => {
  const { root, calls, stop } = await fixture(t);
  const upgrades = path.join(root, 'sandbox/upgrades');
  await mkdir(upgrades, { recursive: true, mode: 0o700 });
  const journal = path.join(upgrades, 'example.restart');
  await writeFile(journal, '{}');
  await writeFile(path.join(upgrades, 'example.prev-profile.json'), '{}');
  assert.equal(await stop(), false);
  assert.deepEqual(calls, []);
  await rm(journal);
  assert.equal(await stop(), true);
  assert.deepEqual(calls, [['jlist'], ['delete', service], ['save', '--force']]);
});

test('a run with uncertain identity protects the gateway until the run is confirmed exited', linux, async t => {
  const { root, stop } = await fixture(t);
  const record = {
    id: 'example', kind: 'component', target: 'component:example', state: 'admitted',
    runnerPid: 1, runnerPidStartTime: '0', pgid: 1, bootId: readBootId(),
    childPid: null, childPidStartTime: null, innerPid: null, innerPidStartTime: null,
    socketDir: sandboxSocketDir(root, 'example'), profileHash: '0'.repeat(64),
    startedAt: new Date().toISOString(), lastError: null,
  };
  writeSandboxRun(root, record);
  assert.equal(await stop(), false);
  writeSandboxRun(root, { ...record, bootId: 'previous-boot' });
  assert.equal(await stop(), true);
});

// Exercises the real kernel lock shared by add and idle reclamation, with injected PM2.
// Run when installation lock ownership or reaping changes. No PM2 daemon is started.
test('an installation in another process protects the gateway until kernel lock release', linux, async t => {
  const { root, calls, stop } = await fixture(t);
  const staging = path.join(root, '.zylos/staging/example-abandoned');
  await mkdir(staging, { recursive: true });
  const child = execFile(process.execPath, ['--input-type=module', '-e', `
    import { acquireSandboxGatewayUse } from ${JSON.stringify(new URL('../sandbox/gateway-lifecycle.js', import.meta.url).href)};
    await acquireSandboxGatewayUse(process.argv[1]);
    process.stdout.write('ready');
    setTimeout(() => {}, 3000);
  `, root], { timeout: 3500 });
  const closed = once(child, 'close');
  t.signal.addEventListener('abort', () => child.kill('SIGKILL'), { once: true });
  try {
    await Promise.race([once(child.stdout, 'data'), closed.then(() => assert.fail('Installer exited before taking the lock'))]);
    assert.equal(await stop(), false);
    assert.deepEqual(calls, []);
  } finally {
    child.kill('SIGKILL');
    assert.equal((await closed)[1], 'SIGKILL');
  }
  assert.equal(await stop(), true);
  assert.deepEqual(calls, [['jlist'], ['delete', service], ['save', '--force']]);
});
