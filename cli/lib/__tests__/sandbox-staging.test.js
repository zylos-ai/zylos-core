import assert from 'node:assert/strict';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { DEFAULT_GATEWAY_RPC_LIMIT } from '../sandbox/limits.js';
import { componentMountArgs } from '../sandbox/mounts.js';
import { assertStagedSourceHash, hashComponentSourceTree, installStagedDependencies, prepareComponentStaging, removeComponentStaging } from '../sandbox/staging.js';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zst-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('sandbox add preview parses text and leaves npm and the live tree untouched', t => {
  const root = fixture(t);
  const source = path.join(root, 'source');
  const home = path.join(root, 'home');
  fs.mkdirSync(source);
  fs.mkdirSync(home);
  const zylos = path.join(root, 'instance');
  fs.mkdirSync(zylos);
  fs.writeFileSync(path.join(source, 'SKILL.md'), '---\nname: preview-test\nlifecycle:\n  npm: true\n---\nDescription\n');
  fs.writeFileSync(path.join(source, 'package.json'), JSON.stringify({ scripts: { postinstall: 'exit 9' } }));
  const cli = new URL('../../commands/add.js', import.meta.url).pathname;
  const env = { ...process.env, ZYLOS_DIR: zylos, HOME: home };
  const result = spawnSync(process.execPath, ['--input-type=module', '-e',
    'await (await import(process.argv[1])).addComponent([process.argv[2], "--sandbox", "--json"]);', cli, source],
  { env, encoding: 'utf8', timeout: 5000 });
  assert.equal(result.status, 0, result.stderr);
  const preview = JSON.parse(result.stdout);
  assert.equal(preview.approvalRequired, true);
  assert.equal(preview.profile.enabled, true);
  assert.equal(preview.profile.autoUpgrade, false);
  assert.match(preview.approvalDigest, /^[a-f0-9]{64}$/);
  assert.equal(fs.existsSync(path.join(zylos, '.claude')), false);
  assert.equal(fs.existsSync(path.join(home, '.npm')), false);
  assert.deepEqual(fs.readdirSync(path.join(zylos, '.zylos/staging')), []);
});

test('staging runs npm ci for a lockfile and rejects source changes while ignoring installed dependencies', async t => {
  const root = fixture(t);
  const staged = await prepareComponentStaging({ root, name: 'test', opId: 'install' }, {
    acquire(_, directory) {
      fs.writeFileSync(path.join(directory, 'SKILL.md'), '---\nname: test\n---\n');
      fs.writeFileSync(path.join(directory, 'package.json'), '{}');
      fs.writeFileSync(path.join(directory, 'package-lock.json'), '{}');
      return { success: true };
    },
  });
  const update = skill => fs.writeFileSync(path.join(staged.directory, 'SKILL.md'), skill);
  await installStagedDependencies({ root, name: 'test', ...staged }, {
    run(options) {
      assert.equal(options.staging, 'test-install');
      assert.equal(options.command, '/zylos/runtime/bin/npm');
      assert.equal(options.args[0], 'ci');
      const child = new EventEmitter();
      child.pid = 12;
      process.nextTick(() => {
        fs.mkdirSync(path.join(staged.directory, 'node_modules'));
        fs.writeFileSync(path.join(staged.directory, 'node_modules/dep.js'), 'dependency');
        assert.equal(hashComponentSourceTree(staged.directory), staged.sourceTreeSha256);
        update('---\nname: test\n---\nModified');
        child.emit('close', 0, null);
      });
      return child;
    },
  });
  assert.throws(() => assertStagedSourceHash(staged.directory, staged.sourceTreeSha256), { code: 'SANDBOX_SOURCE_CHANGED' });
  removeComponentStaging(root, 'test', staged.staging);
  assert.equal(fs.existsSync(staged.directory), false);
});

test('staging caps npm connections below the default gateway limit with or without a lockfile', async t => {
  const root = fixture(t);
  const directory = path.join(root, '.zylos/staging/test-install');
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'package.json'), '{}');

  for (const command of ['install', 'ci']) {
    if (command === 'ci') fs.writeFileSync(path.join(directory, 'package-lock.json'), '{}');
    await installStagedDependencies({ root, name: 'test', staging: 'test-install' }, {
      run({ args }) {
        assert.equal(args[0], command);
        const maxSockets = Number(args.find(arg => arg.startsWith('--maxsockets='))?.split('=')[1]);
        assert.ok(Number.isInteger(maxSockets) && maxSockets > 0 && maxSockets < DEFAULT_GATEWAY_RPC_LIMIT,
          `npm ${command} must set --maxsockets below ${DEFAULT_GATEWAY_RPC_LIMIT}`);
        const child = new EventEmitter();
        process.nextTick(() => child.emit('close', 0, null));
        return child;
      },
    });
  }
});

test('staging exposes only its candidate as a writable host mount and uses a disposable npm cache', async t => {
  const root = fixture(t);
  const staged = await prepareComponentStaging({ root, name: 'test', opId: 'install' }, {
    acquire(_, directory) {
      fs.writeFileSync(path.join(directory, 'SKILL.md'), '---\nname: test\n---\n');
      return { success: true };
    },
  });
  fs.writeFileSync(path.join(root, '.zylos/config.json'), JSON.stringify({ npm_registry: 'https://packages.example/' }));
  const socketDir = path.join(root, 'only-install-socket');
  const args = componentMountArgs(root, { name: 'test' }, socketDir, { staging: staged.staging });
  const values = flag => args.flatMap((arg, index) => arg === flag ? [args.slice(index + 1, index + 3)] : []);
  assert.deepEqual(values('--bind'), [[staged.directory, '/zylos/staging']]);
  assert.ok(values('--setenv').some(pair => pair.join('=') === 'npm_config_cache=/tmp/npm-cache'));
  assert.ok(values('--setenv').some(pair => pair.join('=') === 'npm_config_registry=https://packages.example/'));
  const userConfig = values('--setenv').find(pair => pair[0] === 'npm_config_userconfig')?.[1];
  const globalConfig = values('--setenv').find(pair => pair[0] === 'npm_config_globalconfig')?.[1];
  assert.equal(userConfig, '/tmp/npm-userconfig');
  assert.equal(globalConfig, '/tmp/npm-globalconfig');
  assert.notEqual(userConfig, globalConfig);
  assert.ok(values('--ro-bind').some(pair => pair[0] === socketDir && pair[1] === '/zylos/sock'));
  assert.ok(args.includes('/tmp'));
  assert.equal(args.some(arg => arg.includes('/.npm')), false);
  assert.equal(args.includes('/zylos/component'), false);
});

test('staging egress is scoped to the registry and disappears on unregister', async t => {
  const root = fixture(t);
  const { createConnection } = await import('node:net');
  const { once } = await import('node:events');
  const { startSandboxGateway } = await import('../sandbox/host-gateway.js');
  const { sandboxGatewayRequest } = await import('../sandbox/gateway.js');
  const { prepareSandboxSocketDir, writeSandboxRun } = await import('../sandbox/run-record.js');
  const { stagingProfileHash } = await import('../sandbox/staging.js');
  const name = 'test';
  const staging = 'test-install';
  const id = 'npm';
  const socketDir = prepareSandboxSocketDir(root, id);
  const resolved = [];
  const gateway = await startSandboxGateway({
    root,
    verify: async () => ({ status: 'live', runner: 'verified' }),
    resolve: async domain => { resolved.push(domain); return ['9.9.9.9']; },
    dial: async () => { throw new Error('Injected dial failure'); },
  });
  t.after(gateway.close);
  writeSandboxRun(root, {
    id, kind: 'component', target: 'component:' + name, state: 'running', staging,
    runnerPid: 1, runnerPidStartTime: '1', pgid: 1, bootId: 'test',
    childPid: 2, childPidStartTime: '2', innerPid: 3, innerPidStartTime: '3',
    socketDir, profileHash: stagingProfileHash(root, staging), startedAt: new Date().toISOString(), lastError: null,
  }, { create: true });
  await sandboxGatewayRequest(root, 'register', id);
  assert.deepEqual(fs.readdirSync(socketDir), ['egress.sock']);
  async function connect(authority) {
    const socket = createConnection(path.join(socketDir, 'egress.sock'));
    try {
      await once(socket, 'connect');
      socket.write('CONNECT ' + authority + ' HTTP/1.1\r\nHost: ' + authority + '\r\n\r\n');
      const [response] = await once(socket, 'data');
      return response.toString();
    } finally {
      socket.destroy();
    }
  }
  assert.match(await connect('example.org:443'), /403 Forbidden/);
  assert.match(await connect('registry.npmjs.org:444'), /403 Forbidden/);
  assert.deepEqual(resolved, []);
  assert.match(await connect('registry.npmjs.org:443'), /502 Bad Gateway/);
  assert.deepEqual(resolved, ['registry.npmjs.org']);
  await sandboxGatewayRequest(root, 'unregister', id);
  assert.deepEqual(fs.readdirSync(socketDir), []);
});
