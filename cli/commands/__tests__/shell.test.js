import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const shellModule = new URL('../shell.js', import.meta.url).href;
const runShell = `await (await import(${JSON.stringify(shellModule)})).shellCommand();`;

async function startShell(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-'));
  const receive = path.join(root, '.claude/skills/comm-bridge/scripts/c4-receive.js');
  fs.mkdirSync(path.dirname(receive), { recursive: true });
  fs.writeFileSync(receive, '');
  const tmp = path.join(root, 'tmp');
  fs.mkdirSync(tmp, { mode: 0o700 });
  const env = { ...process.env, TMPDIR: tmp, ZYLOS_DIR: root, NO_COLOR: '1' };
  const child = spawn(process.execPath, ['--input-type=module', '-e', runShell], { env });
  const closed = once(child, 'close');
  t.after(async () => {
    child.kill('SIGKILL');
    await closed;
    fs.rmSync(root, { recursive: true, force: true });
  });
  let output = '';
  const ready = new Promise(resolve => {
    child.stdout.on('data', data => {
      output += data;
      if (output.includes('you> ')) resolve(true);
    });
  });
  const timeout = AbortSignal.timeout(3000);
  const timedOut = once(timeout, 'abort').then(() => false);
  assert.equal(await Promise.race([ready, closed.then(() => false), timedOut]), true, output);
  const directories = fs.readdirSync(tmp);
  assert.equal(directories.length, 1);
  const directory = path.join(tmp, directories[0]);
  const socket = path.join(directory, 'shell.sock');
  assert.equal(fs.lstatSync(socket).isSocket(), true);

  return {
    directory,
    socket,
    async crash() {
      child.kill('SIGKILL');
      assert.deepEqual(await closed, [null, 'SIGKILL']);
      assert.equal(fs.lstatSync(socket).isSocket(), true);
    },
    restart({ foreignOwner = false } = {}) {
      const mockOwner = foreignOwner ? `
        import fs from 'node:fs';
        const lstat = fs.lstatSync;
        fs.lstatSync = (file, ...options) => {
          const stat = lstat(file, ...options);
          if (file === ${JSON.stringify(directory)}) stat.uid = process.getuid() + 1;
          return stat;
        };
      ` : '';
      const result = spawnSync(process.execPath, ['--input-type=module', '-e', mockOwner + runShell], {
        env, input: '/quit\n', encoding: 'utf8', timeout: 3000,
      });
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr);
    },
  };
}

test('shell startup removes the socket directory left by SIGKILL', async t => {
  const shell = await startShell(t);
  await shell.crash();
  shell.restart();
  assert.equal(fs.existsSync(shell.directory), false);
});

test('shell startup preserves a running shell socket', async t => {
  const shell = await startShell(t);
  shell.restart();
  assert.equal(fs.lstatSync(shell.socket).isSocket(), true);
});

test('shell startup preserves a stale directory with unexpected contents', async t => {
  const shell = await startShell(t);
  await shell.crash();
  const extra = path.join(shell.directory, 'extra');
  fs.writeFileSync(extra, 'keep');
  shell.restart();
  assert.equal(fs.readFileSync(extra, 'utf8'), 'keep');
  assert.equal(fs.lstatSync(shell.socket).isSocket(), true);
});

test('shell startup preserves a stale directory belonging to another UID', async t => {
  const shell = await startShell(t);
  await shell.crash();
  shell.restart({ foreignOwner: true });
  assert.equal(fs.lstatSync(shell.socket).isSocket(), true);
});
