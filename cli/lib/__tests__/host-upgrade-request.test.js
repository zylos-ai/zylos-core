import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { requestHostUpgrade } from '../sandbox/host-upgrade-request.js';
import { previewComponentProfile } from '../sandbox/profile.js';

const run = promisify(execFile);
const script = fileURLToPath(new URL('../../../skills/comm-bridge/scripts/upgrade-request.js', import.meta.url));
const upgradeCommand = new URL('../../commands/component.js', import.meta.url).href;

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'host-upgrade-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, '.zylos'));
  await fs.writeFile(path.join(root, '.zylos/components.json'), '{"example":{}}');
  const profiles = path.join(root, 'sandbox/profiles/components');
  await fs.mkdir(profiles, { recursive: true, mode: 0o700 });
  const { profile } = previewComponentProfile(root, 'example', root, null);
  return {
    root,
    writeProfile: changes => fs.writeFile(path.join(profiles, 'example.json'),
      typeof changes === 'string' ? changes : JSON.stringify({ ...profile, ...changes }), { mode: 0o600 }),
  };
}

test('host script refuses arguments, missing identities and disabled or invalid profiles', async t => {
  const { root, writeProfile } = await fixture(t);
  async function refuse(identity, code, args = []) {
    await assert.rejects(run(process.execPath, [script, ...args], {
      env: { ...process.env, ZYLOS_DIR: root, ZYLOS_COMPONENT: identity },
    }), error => {
      assert.equal(error.code, 1);
      assert.deepEqual(JSON.parse(error.stdout), { ok: false, code });
      return true;
    });
  }
  await refuse('', 'INVALID_ARGS', ['other-component']);
  await refuse('', 'COMPONENT_IDENTITY_REQUIRED');
  await refuse('other-component', 'COMPONENT_IDENTITY_INVALID');
  await refuse('example', 'AUTO_UPGRADE_DISABLED');
  await writeProfile({ enabled: true, autoUpgrade: true });
  await refuse('example', 'COMPONENT_IDENTITY_INVALID');
  await writeProfile('{');
  await refuse('example', 'INVALID_SANDBOX_PROFILE');
});

test('authorized request detaches a worker for the requesting component with Core environment', async t => {
  const { root, writeProfile } = await fixture(t);
  await writeProfile({ autoUpgrade: true });
  const child = new EventEmitter();
  let unreferenced = false;
  child.unref = () => { unreferenced = true; };
  let opId;
  const result = await requestHostUpgrade('example', {
    root,
    checkLock: () => ({ locked: false }),
    launch(executable, args, options) {
      assert.equal(executable, process.execPath);
      assert.match(args[0], /\/host-upgrade-worker\.js$/);
      assert.equal(args[1], 'example');
      opId = args[2];
      assert.match(opId, /^upgrade-[0-9a-f-]{36}$/);
      assert.equal(options.detached, true);
      assert.equal(options.stdio, 'ignore');
      assert.equal(options.cwd, root);
      assert.equal(options.env.ZYLOS_DIR, root);
      for (const key of ['ZYLOS_COMPONENT', 'ZYLOS_SESSION_GROUP', 'ZYLOS_RUN_ID', 'ZYLOS_SYSTEM_SEND']) {
        assert.equal(Object.hasOwn(options.env, key), false, key);
      }
      queueMicrotask(() => child.emit('spawn'));
      return child;
    },
  });
  assert.equal(unreferenced, true);
  assert.deepEqual(result, { name: 'example', opId, phase: 'preparing' });
});

test('a worker spawn error does not return an accepted receipt', async t => {
  const { root, writeProfile } = await fixture(t);
  await writeProfile({ autoUpgrade: true });
  await assert.rejects(requestHostUpgrade('example', {
    root,
    checkLock: () => ({ locked: false }),
    launch() {
      const child = new EventEmitter();
      queueMicrotask(() => child.emit('error', new Error('spawn failed')));
      return child;
    },
  }), { code: 'UPGRADE_REQUEST_FAILED' });
});

test('a host upgrade with an existing lock is rejected before starting a worker', async t => {
  const { root, writeProfile } = await fixture(t);
  await writeProfile({ autoUpgrade: true });
  await assert.rejects(requestHostUpgrade('example', {
    root,
    checkLock(name) {
      assert.equal(name, 'example');
      return { locked: true };
    },
    launch() {
      assert.fail('an upgrade is already in progress');
    },
  }), { code: 'UPGRADE_IN_PROGRESS' });
});

async function upgradeFixture(t, hook) {
  const { root, writeProfile } = await fixture(t);
  const source = path.join(root, 'source');
  const installed = path.join(root, '.claude/skills/example');
  const registration = path.join(root, '.zylos/components.json');
  await fs.mkdir(source);
  await fs.mkdir(installed, { recursive: true });
  await fs.writeFile(registration, JSON.stringify({
    example: { version: '1.0.0', source: { type: 'local-dir', path: source } },
  }));
  await fs.writeFile(path.join(installed, 'SKILL.md'), '---\nname: example\nversion: 1.0.0\n---\n');
  await fs.writeFile(path.join(source, 'SKILL.md'), [
    '---', 'name: example', 'version: 1.1.0', 'lifecycle:', '  hooks:',
    '    post-upgrade: upgrade.mjs', '---', '',
  ].join('\n'));
  await fs.writeFile(path.join(source, 'upgrade.mjs'), hook);
  await writeProfile({ autoUpgrade: true });
  return { root, registration, installed, source };
}

test('the host upgrade completes after its request process exits', { timeout: 30000 }, async t => {
  const { root, registration } = await upgradeFixture(t, `
    import { existsSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    import { setTimeout } from 'node:timers/promises';
    const deadline = Date.now() + 5000;
    while (!existsSync(join(process.env.ZYLOS_DIR, 'request-exited'))) {
      if (Date.now() > deadline) process.exit(1);
      await setTimeout(20);
    }
    if (process.env.ZYLOS_COMPONENT !== undefined) process.exit(1);
    writeFileSync(join(process.env.ZYLOS_DIR, 'hook-completed'), '');
  `);
  const { stdout } = await run(process.execPath, [script], {
    env: {
      ...process.env,
      ZYLOS_DIR: root,
      ZYLOS_COMPONENT: 'example',
      PATH: root,
    },
    timeout: 10000,
  });
  const receipt = JSON.parse(stdout);
  assert.equal(receipt.ok, true);
  assert.equal(receipt.name, 'example');
  assert.equal(receipt.phase, 'preparing');
  await fs.writeFile(path.join(root, 'request-exited'), '');

  const deadline = Date.now() + 15000;
  let version;
  do {
    version = JSON.parse(await fs.readFile(registration, 'utf8')).example.version;
    if (version === '1.1.0') {
      await fs.access(path.join(root, 'hook-completed'));
      return;
    }
    await delay(50);
  } while (Date.now() < deadline);
  assert.equal(version, '1.1.0');
});

test('a failed host upgrade restores the installed component', async t => {
  const { root, registration, installed, source } = await upgradeFixture(t, '');
  await fs.writeFile(path.join(source, 'package.json'), '{"name":"example","version":"1.1.0"}');
  const { stdout } = await run(process.execPath, ['--input-type=module', '-e', `
    import { runAutomaticHostUpgrade } from ${JSON.stringify(upgradeCommand)};
    console.log(JSON.stringify(await runAutomaticHostUpgrade('example')));
  `], {
    env: { ...process.env, ZYLOS_DIR: root, PATH: root },
    timeout: 15000,
  });
  const result = JSON.parse(stdout);
  assert.equal(result.success, false);
  assert.equal(result.failedStep, 4);
  assert.equal(result.rollback.performed, true);
  assert.ok(result.rollback.steps.every(step => step.success));
  assert.equal(JSON.parse(await fs.readFile(registration, 'utf8')).example.version, '1.0.0');
  assert.match(await fs.readFile(path.join(installed, 'SKILL.md'), 'utf8'), /version: 1\.0\.0/);
});
