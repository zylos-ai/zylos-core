import assert from 'node:assert/strict';
import * as childProcess from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

const execute = promisify(childProcess.execFile);

test('the internal socket uses the real gateway identity check for full access', {
  skip: process.platform !== 'linux', timeout: 10000,
}, async t => {
  const root = mkdtempSync(join(tmpdir(), 'gw-peer-'));
  const grants = [{ action: 'schedules.read', scope: { channel: '*' } }];
  const gateway = {
    name: 'sandbox-gateway', pid: process.pid, pm2_env: {
      status: 'online', exec_mode: 'fork_mode', exec_interpreter: 'node',
      pm_uptime: Date.now(), ZYLOS_COMPONENT: '', node_args: ['--disable-sigusr1'],
    },
  };
  const execWithPm2Fixture = Object.assign((...args) => childProcess.execFile(...args), {
    [promisify.custom]: async (file, args, options) => {
      if (file !== 'pm2') return execute(file, args, options);
      assert.deepEqual(args, ['jlist']);
      return { stdout: JSON.stringify([gateway]) };
    },
  });
  t.mock.module('node:child_process', { namedExports: { ...childProcess, execFile: execWithPm2Fixture } });
  const { createSandboxInternalHandler, listenSandboxInternal, SANDBOX_ROUTES } = await import('../internal-channel.js');
  const handlers = Object.fromEntries(SANDBOX_ROUTES.map(({ handler }) => [handler, assert.fail]));
  const socket = await listenSandboxInternal(root, createSandboxInternalHandler(handlers, {
    root,
    readGrants: () => grants,
    main: (_req, res) => res.end('{}'),
  }));
  t.after(async () => {
    await new Promise(resolve => socket.close(resolve));
    rmSync(root, { recursive: true, force: true });
  });

  const request = {
    socketPath: join(root, 'sandbox/dashboard-internal.sock'),
    path: '/api/schedules',
    agent: false,
    headers: {
      'x-zylos-sandbox-source': 'component:telegram',
      'x-zylos-sandbox-channel': 'telegram',
      'x-zylos-sandbox-actions': '',
      'x-zylos-sandbox-grants': Buffer.from(JSON.stringify(grants)).toString('base64'),
    },
  };
  const [accepted] = await once(http.get(request), 'response');
  accepted.resume();
  assert.equal(accepted.statusCode, 200);

  const { stdout } = await execute(process.execPath, ['--input-type=module', '-e', `
    import http from 'node:http';
    const request = JSON.parse(process.argv[1]);
    http.get(request, response => {
      response.resume();
      process.stdout.write(String(response.statusCode));
    });
  `, JSON.stringify(request)], { timeout: 5000 });
  assert.equal(stdout, '403');
});
