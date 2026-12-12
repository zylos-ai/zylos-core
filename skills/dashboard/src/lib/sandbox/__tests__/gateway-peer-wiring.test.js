import assert from 'node:assert/strict';
import * as childProcess from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { toolPath } from '../../../../../comm-bridge/scripts/tool-paths.js';
import { realPeerSkip } from '../../__tests__/helpers/host-peer-prerequisites.js';

const execute = promisify(childProcess.execFile);

test('the internal socket uses the real gateway identity check for full access', {
  skip: realPeerSkip, timeout: 10000,
}, async t => {
  const root = mkdtempSync(join(tmpdir(), 'gw-peer-'));
  const grants = [{ action: 'schedules.read', scope: { channel: '*' } }];
  const gateway = {
    name: 'sandbox-gateway', pm2_env: {
      status: 'online', exec_mode: 'fork_mode', exec_interpreter: 'node',
      pm_uptime: Date.now(), ZYLOS_COMPONENT: '', node_args: ['--disable-sigusr1'],
    },
  };
  const ssExecutables = [];
  const execWithPm2Fixture = Object.assign((...args) => childProcess.execFile(...args), {
    [promisify.custom]: async (file, args, options) => {
      if (args[0] === '-xpnH') ssExecutables.push(file);
      if (file !== toolPath('pm2')) return execute(file, args, options);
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
  const send = () => execute(process.execPath, ['--disable-sigusr1', '--input-type=module', '-e', `
    import http from 'node:http';
    const request = JSON.parse(process.argv[1]);
    http.get(request, async response => {
      const chunks = [];
      for await (const chunk of response) chunks.push(chunk);
      process.stdout.write(JSON.stringify({
        status: response.statusCode, body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
  `, JSON.stringify(request)], {
    timeout: 5000,
    env: { HOME: process.env.HOME, PM2_HOME: process.env.PM2_HOME, ZYLOS_DIR: process.env.ZYLOS_DIR },
  });
  const accepted = send();
  gateway.pid = accepted.child.pid;
  const allowed = JSON.parse((await accepted).stdout);
  assert.equal(allowed.status, 200, allowed.body);
  const rejected = JSON.parse((await send()).stdout);
  assert.equal(rejected.status, 403, rejected.body);
  assert.equal(JSON.parse(rejected.body).error.code, 'COMPONENT_PEER_MISMATCH');
  assert.ok(ssExecutables.length > 0);
  for (const file of ssExecutables) assert.match(file, /^\/(?:usr\/)?s?bin\/ss$/);
});
