// Run only under a dedicated test system user with isolated HOME, ZYLOS_DIR,
// PM2_HOME and a short TMPDIR, using TZ=Asia/Singapore. Each fixture uses
// temporary directories, a Unix socket gateway stand-in, and a PM2 stub to
// avoid touching live resources. These tests do not start tmux or use a database.
//
// Real zylos.js subprocesses exercise sandbox profile replacement, rejection,
// and rollback through add --sandbox and uninstall. Run when changing sandbox
// install in cli/commands/add.js, profile reads in cli/lib/sandbox/profile.js,
// or uninstall profile handling. Skip on non-Linux or for unrelated changes.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { TEST_RUN_ROOT } from '../cli/lib/test-home-guard.js';
import { defaultProfile } from '../skills/dashboard/public/js/wb/sandbox-profile.js';

const cli = new URL('../cli/zylos.js', import.meta.url).pathname;
const probeModule = new URL('../cli/lib/sandbox/probe.js', import.meta.url).href;
const mockProbe = `data:text/javascript,${encodeURIComponent(`
  import { mock } from 'node:test';
  const probeModule = ${JSON.stringify(probeModule)};
  mock.module(probeModule, { namedExports: {
    ...await import(probeModule),
    probeSandboxSupport: () => ({ ok: true }),
  } });
`)}`;
const runFile = promisify(execFile);
const linux = { skip: process.platform !== 'linux' };
const name = 'example';
const leftover = { ...defaultProfile(name), enabled: true, autoUpgrade: true };

async function fixture(t, reload = () => 200) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reinstall-'));
  const source = path.join(root, name);
  const instance = path.join(root, 'instance');
  const fixtureHome = path.join(root, 'home');
  const pm2Home = path.join(root, 'pm2');
  const tmp = path.join(root, 'tmp');
  const data = path.join(instance, 'components', name);
  const skill = path.join(instance, '.claude/skills', name);
  const registry = path.join(instance, '.zylos/components.json');
  const profile = path.join(instance, 'sandbox/profiles/components', name + '.json');
  const pm2 = path.join(root, 'pm2-stub');
  const server = http.createServer((request, response) => {
    request.resume();
    response.statusCode = request.url === '/admin/reload' ? reload(profile) : 200;
    response.end(JSON.stringify({ ok: response.statusCode === 200 }));
  });
  t.after(async () => {
    if (server.listening) await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  });
  for (const dir of [source, fixtureHome, pm2Home, tmp, path.dirname(registry), path.dirname(profile)]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  fs.writeFileSync(path.join(source, 'SKILL.md'), [
    '---',
    'name: example',
    'version: 1.0.0',
    'lifecycle:',
    '  service:',
    '    entry: service.js',
    'sandbox: {}',
    '---',
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(source, 'service.js'), '');
  fs.writeFileSync(registry, '{}\n');
  fs.writeFileSync(pm2, '#!/bin/sh\nif [ "$1" = jlist ]; then echo "[]"; fi\n', { mode: 0o700 });
  fs.writeFileSync(path.join(instance, '.zylos/config.json'), JSON.stringify({ tool_path_pm2: pm2 }));
  server.listen(path.join(instance, 'sandbox/admin.sock'));
  await once(server, 'listening');

  async function run(args, expected = 0, { yes = true } = {}) {
    const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('ZYLOS_')));
    const env = {
      ...inherited,
      HOME: fixtureHome,
      ZYLOS_DIR: instance,
      PM2_HOME: pm2Home,
      TMPDIR: tmp,
      // The runner's HOME guard uses this metadata to validate the fixture paths.
      [TEST_RUN_ROOT]: process.env[TEST_RUN_ROOT],
    };
    const result = await runFile(process.execPath, [
      '--experimental-test-module-mocks', '--import', mockProbe, cli, ...args, ...(yes ? ['--yes'] : []), '--json',
    ],
      { cwd: root, env, timeout: 10000 }).catch(error => error);
    assert.ok(!result.signal, 'CLI terminated by signal ' + result.signal);
    assert.equal(result.code ?? 0, expected, result.stdout + result.stderr || result.message);
    return JSON.parse(result.stdout);
  }

  function assertInstalled(installed) {
    assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(registry)), name), installed);
    assert.equal(fs.existsSync(skill), installed);
  }

  return {
    profile, data, run, assertInstalled,
    add: (...args) => run(['add', source, '--sandbox', ...args]),
    addWithoutConfirmation: () => run(['add', source, '--sandbox'], 0, { yes: false }),
    approve: (digest, expected) => run(['add', source, '--sandbox', '--approve-sandbox', digest], expected),
    readBytes: () => fs.readFileSync(profile),
    writeProfile: (value, mode = 0o600) => fs.writeFileSync(profile, value, { mode }),
  };
}

test('approved sandbox add replaces a leftover profile with the preview', linux, async t => {
  const f = await fixture(t);
  const old = Buffer.from(JSON.stringify(leftover));
  f.writeProfile(old);
  const preview = await f.add('--check');
  assert.equal(preview.action, 'add_sandbox_preview');
  assert.deepEqual(f.readBytes(), old);
  f.assertInstalled(false);

  assert.equal((await f.approve(preview.approvalDigest)).success, true);
  f.assertInstalled(true);
  const installed = JSON.parse(f.readBytes());
  assert.deepEqual(installed, preview.profile);
  assert.equal(installed.autoUpgrade, false);
});

test('ordinary uninstall preserves data and the next approved sandbox add writes the preview profile', linux, async t => {
  const f = await fixture(t);
  const initial = await f.add('--check');
  assert.equal((await f.approve(initial.approvalDigest)).success, true);
  f.assertInstalled(true);
  f.writeProfile(JSON.stringify(leftover));
  fs.mkdirSync(f.data, { recursive: true });
  const dataFile = path.join(f.data, 'kept.txt');
  fs.writeFileSync(dataFile, 'keep this data');

  assert.equal((await f.run(['uninstall', name])).success, true);
  f.assertInstalled(false);
  const retained = f.readBytes();
  assert.equal(JSON.parse(retained).autoUpgrade, true);
  assert.equal(fs.readFileSync(dataFile, 'utf8'), 'keep this data');

  const preview = await f.add('--check');
  assert.deepEqual(f.readBytes(), retained);
  assert.equal((await f.approve(preview.approvalDigest)).success, true);
  f.assertInstalled(true);
  const installed = JSON.parse(f.readBytes());
  assert.deepEqual(installed, preview.profile);
  assert.equal(installed.autoUpgrade, false);
  assert.equal(fs.readFileSync(dataFile, 'utf8'), 'keep this data');
});

test('absent and mismatched digests leave the leftover profile and installation state intact', linux, async t => {
  const f = await fixture(t);
  const old = Buffer.from(JSON.stringify(leftover));
  f.writeProfile(old);

  const preview = await f.addWithoutConfirmation();
  assert.equal(preview.action, 'add_sandbox_preview');
  assert.equal(preview.approvalRequired, true);
  assert.deepEqual(f.readBytes(), old);
  f.assertInstalled(false);

  const wrongDigest = (preview.approvalDigest[0] === '0' ? '1' : '0') + preview.approvalDigest.slice(1);
  const refused = await f.approve(wrongDigest, 1);
  assert.equal(refused.success, false);
  assert.match(refused.message, /Approval no longer matches the staged artifact and profile/);
  assert.deepEqual(f.readBytes(), old);
  f.assertInstalled(false);
});

test('a pre-publish failure restores the old profile bytes', linux, async t => {
  const old = Buffer.from(JSON.stringify(leftover, null, '\t').replaceAll('\n', '\r\n') + '\r\n');
  const reloads = [];
  const f = await fixture(t, profile => {
    reloads.push(fs.readFileSync(profile));
    return reloads.length === 1 ? 503 : 200;
  });
  f.writeProfile(old);

  const preview = await f.add('--check');
  const failed = await f.approve(preview.approvalDigest, 1);
  assert.match(failed.message, /Sandbox gateway did not load the approved profile/);
  f.assertInstalled(false);
  assert.deepEqual(f.readBytes(), old);
  assert.equal(reloads.length, 2);
  assert.deepEqual(JSON.parse(reloads[0]), preview.profile);
  assert.deepEqual(reloads[1], old);
});

test('a pre-publish failure removes a new profile when there was no previous file', linux, async t => {
  const f = await fixture(t, profile => fs.existsSync(profile) ? 503 : 200);
  const preview = await f.add('--check');
  const failed = await f.approve(preview.approvalDigest, 1);
  assert.match(failed.message, /Sandbox gateway did not load the approved profile/);
  f.assertInstalled(false);
  assert.equal(fs.existsSync(f.profile), false);
});

test('rollback preserves an identical profile published under a different inode', linux, async t => {
  let writtenInode, replacement;
  const f = await fixture(t, profile => {
    if (replacement) return 200;
    // Keep the approved bytes so the inode guard alone distinguishes the files.
    const temporary = profile + '.replacement';
    writtenInode = fs.statSync(profile).ino;
    const bytes = fs.readFileSync(profile);
    fs.writeFileSync(temporary, bytes, { mode: 0o600 });
    fs.renameSync(temporary, profile);
    replacement = { bytes, ino: fs.statSync(profile).ino };
    return 503;
  });
  f.writeProfile(JSON.stringify(leftover));

  const preview = await f.add('--check');
  const failed = await f.approve(preview.approvalDigest, 1);
  assert.match(failed.message, /Sandbox gateway did not load the approved profile/);
  f.assertInstalled(false);
  assert.notEqual(replacement.ino, writtenInode);
  assert.equal(fs.statSync(f.profile).ino, replacement.ino);
  assert.deepEqual(f.readBytes(), replacement.bytes);
});

test('a group-writable old profile is replaced on success and discarded on rollback', linux, async t => {
  for (const status of [200, 503]) {
    await t.test(`gateway reload returns ${status}`, async t => {
      const f = await fixture(t, profile => fs.existsSync(profile) ? status : 200);
      f.writeProfile(JSON.stringify(leftover));
      fs.chmodSync(f.profile, 0o660);
      const preview = await f.add('--check');

      if (status === 200) {
        assert.equal((await f.approve(preview.approvalDigest)).success, true);
        f.assertInstalled(true);
        assert.equal(fs.statSync(f.profile).mode & 0o777, 0o600);
        assert.deepEqual(JSON.parse(f.readBytes()), preview.profile);
      } else {
        const failed = await f.approve(preview.approvalDigest, 1);
        assert.match(failed.message, /Sandbox gateway did not load the approved profile/);
        f.assertInstalled(false);
        assert.equal(fs.existsSync(f.profile), false);
      }
    });
  }
});
