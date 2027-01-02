import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { defaultProfile } from '../../../skills/dashboard/public/js/wb/sandbox-profile.js';
import { frame, readFrames, writeFrame } from '../sandbox/exec-protocol.mjs';
import { execSocketName, prepareSandboxSocketDir, readBootId, readProcStat, writeSandboxRun } from '../sandbox/run-record.js';
import { UPGRADE_BLOCKED_EXIT, upgradeTransactionPath } from '../sandbox/admission.js';

const cli = new URL('../../zylos.js', import.meta.url).pathname;

function fixture(t, { sandbox = false, bins = {} } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'component-exec-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.zylos'));
  fs.writeFileSync(path.join(root, '.zylos/components.json'), JSON.stringify({
    sample: { bin: bins }, other: { bin: { 'other-fixture-command': process.execPath } },
  }));
  if (sandbox) {
    const profiles = path.join(root, 'sandbox/profiles/components');
    fs.mkdirSync(profiles, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(profiles, 'sample.json'),
      JSON.stringify({ ...defaultProfile('sample'), enabled: true }), { mode: 0o600 });
  }
  return {
    root,
    share: path.join(root, 'workspace/share/sample'),
    skillDir: path.join(root, '.claude/skills/sample'),
    env: { ...process.env, ZYLOS_DIR: root },
  };
}

function run(f, args, input) {
  const result = spawnSync(process.execPath, [cli, 'component', 'exec', ...args], {
    env: f.env, input, timeout: 5000, encoding: 'utf8',
  });
  assert.ifError(result.error);
  return result;
}

test('Host exec uses the share as cwd and PWD and passes argv unchanged', t => {
  const f = fixture(t);
  const extra = ['', 'one two', '"quoted"', "single'quote", '--help', '--upstream-config=sentinel', '--', 'literal ; argument'];
  const result = run(f, ['sample', '--', process.execPath, '-e',
    'console.log(JSON.stringify([process.cwd(), process.env.PWD, process.argv.slice(1)]))', '--', ...extra]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.deepEqual(JSON.parse(result.stdout), [f.share, f.share, extra]);
});

test('Host exec preserves streams, EOF and a nonzero child exit', t => {
  const f = fixture(t);
  const args = ['sample', '--', process.execPath, '--input-type=module', '-e', `
    let bytes = 0;
    for await (const chunk of process.stdin) bytes += chunk.length;
    console.log(bytes);
    console.error('child stderr');
    process.exitCode = 3;
  `];
  for (const length of [0, 1024 * 1024]) {
    const result = run(f, args, Buffer.alloc(length));
    assert.equal(result.status, 3);
    assert.equal(result.stdout, length + '\n');
    assert.equal(result.stderr, 'child stderr\nzylos-exec: If the command uses files, put them in ' + f.share + ' and pass only their filenames.\n');
  }
});

test('Host exec resolves the selected component bin and distinguishes spawn failures', t => {
  const f = fixture(t, { bins: { 'demo-cli': path.join('bin', 'demo-cli') } });
  const other = { ...f, skillDir: path.join(f.root, '.claude/skills/other') };
  for (const [component, output] of [[f, 'own bin'], [other, 'other bin']]) {
    declareBin(component, 'run.js');
    fs.writeFileSync(path.join(component.skillDir, 'run.js'), '#!/usr/bin/env node\nconsole.log(' + JSON.stringify(output) + ')\n', { mode: 0o600 });
  }
  fs.mkdirSync(path.join(f.root, 'bin'));
  const shared = path.join(f.root, 'bin/demo-cli');
  fs.symlinkSync(path.join(other.skillDir, 'run.js'), shared);
  fs.writeFileSync(path.join(f.root, '.zylos/components.json'), JSON.stringify({
    sample: { bin: { 'demo-cli': shared } }, other: { bin: { 'demo-cli': shared } },
  }));
  const result = run(f, ['sample', '--', 'demo-cli']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'own bin\n');
  const otherResult = run(f, ['other', '--', 'demo-cli']);
  assert.equal(otherResult.status, 0, otherResult.stderr);
  assert.equal(otherResult.stdout, 'other bin\n');
  assert.equal(run(f, ['sample', '--', 'other-fixture-command']).status, 127);
  fs.writeFileSync(path.join(f.share, 'unexecutable'), '', { mode: 0o600 });
  const denied = run(f, ['sample', '--', './unexecutable']);
  assert.equal(denied.status, 126);
  assert.match(denied.stderr, /^zylos-exec: /);
});

test('exec rejects missing components and malformed arguments before launch', t => {
  const f = fixture(t, { sandbox: true });
  for (const args of [
    ['missing', '--', process.execPath], ['sample', process.execPath],
    ['sample', '--'],
  ]) {
    const result = run(f, args);
    assert.equal(result.status, 125, result.stderr);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /^zylos-exec: /);
  }
  assert.equal(fs.existsSync(f.share), false);
});

function declareBin(f, target) {
  fs.mkdirSync(f.skillDir, { recursive: true });
  fs.writeFileSync(path.join(f.skillDir, 'SKILL.md'), '---\nbin:\n  demo-cli: ' + JSON.stringify(target) + '\n---\n');
}

async function executionSocket(t, f, respond) {
  const runner = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { detached: true, stdio: ['pipe', 'ignore', 'ignore'] });
  const runnerClosed = once(runner, 'close');
  t.after(async () => {
    runner.kill('SIGKILL');
    await runnerClosed;
  });
  await once(runner, 'spawn');
  const proc = readProcStat(runner.pid);
  const observer = readProcStat(process.pid);
  const id = 'test-service';
  const socketDir = prepareSandboxSocketDir(f.root, id);
  writeSandboxRun(f.root, {
    id, kind: 'component', role: 'service', target: 'component:sample', state: 'running',
    bootId: readBootId(),
    pgid: runner.pid, runnerPid: runner.pid, runnerPidStartTime: proc.startTime,
    childPid: process.pid, childPidStartTime: observer.startTime,
    innerPid: process.pid, innerPidStartTime: observer.startTime,
    socketDir, profileHash: 'a'.repeat(64), startedAt: new Date().toISOString(), lastError: null,
  });
  const socketPath = path.join(socketDir, execSocketName);
  const connections = new Set();
  const server = net.createServer(connection => {
    connections.add(connection);
    connection.on('error', () => connection.destroy());
    connection.once('close', () => connections.delete(connection));
    respond(connection).catch(error => connection.destroy(error));
  });
  t.after(() => {
    server.close();
    for (const connection of connections) connection.destroy();
  });
  server.listen(socketPath);
  await once(server, 'listening');
  fs.chmodSync(socketPath, 0o600);
}

async function runSandbox(t, f, ...args) {
  const child = spawn(process.execPath, [cli, 'component', 'exec', 'sample', '--', ...args], {
    env: f.env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000, killSignal: 'SIGKILL',
  });
  const closed = once(child, 'close');
  t.after(async () => {
    child.kill('SIGKILL');
    await closed;
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', data => { stdout += data; });
  child.stderr.setEncoding('utf8').on('data', data => { stderr += data; });
  const [code, signal] = await closed;
  assert.equal(signal, null, stderr);
  return { code, stdout, stderr };
}

test('Sandbox exec resolves the declared bin, adds owner execute permission and uses the share', { timeout: 8000 }, async t => {
  const f = fixture(t, { sandbox: true });
  const target = path.join(f.skillDir, 'bin/run.js');
  declareBin(f, 'bin/run.js');
  fs.mkdirSync(path.dirname(target));
  fs.writeFileSync(target, '#!/usr/bin/env node\n', { mode: 0o600 });
  const requests = [];
  await executionSocket(t, f, async socket => {
    const { value } = await readFrames(socket).next();
    requests.push(JSON.parse(value.data));
    await writeFrame(socket, frame.started);
    await writeFrame(socket, frame.stdout, Buffer.from('command output\n'));
    await writeFrame(socket, frame.stderr, Buffer.from('command stderr\n'));
    await writeFrame(socket, frame.exit, { code: 0, signal: null });
  });

  assert.equal(fs.existsSync(f.share), false);
  const args = ['a b', '--literal'];
  assert.deepEqual(await runSandbox(t, f, 'demo-cli', ...args), {
    code: 0, stdout: 'command output\n', stderr: 'command stderr\n',
  });
  assert.deepEqual(requests, [{ argv: ['/zylos/component/bin/run.js', ...args], workdir: 'share' }]);
  assert.equal(fs.statSync(target).mode & 0o777, 0o755);
  assert.ok(fs.statSync(f.share).isDirectory());
});

test('Sandbox exec rejects invalid declared targets before changing permissions or sending a request', { timeout: 8000 }, async t => {
  const f = fixture(t, { sandbox: true });
  const outside = path.join(path.dirname(f.skillDir), 'outside.js');
  declareBin(f, '../outside.js');
  fs.writeFileSync(outside, '', { mode: 0o600 });
  fs.symlinkSync(outside, path.join(f.skillDir, 'link'));
  let connections = 0;
  await executionSocket(t, f, async socket => { connections += 1; socket.destroy(); });

  for (const target of ['../outside.js', outside, 'link', '.']) {
    declareBin(f, target);
    const result = await runSandbox(t, f, 'demo-cli');
    assert.equal(result.code, 125, result.stderr);
    assert.equal(fs.statSync(outside).mode & 0o777, 0o600);
  }
  assert.equal(connections, 0);
});

test('Sandbox exec leaves PATH lookup to the service and prints the share hint for command failure only', { timeout: 8000 }, async t => {
  const f = fixture(t, { sandbox: true });
  const requests = [];
  await executionSocket(t, f, async socket => {
    const { value } = await readFrames(socket).next();
    const request = JSON.parse(value.data);
    requests.push(request);
    if (requests.length === 3) {
      await writeFrame(socket, frame.rejected, { message: 'Fixture refused the request' });
      return;
    }
    await writeFrame(socket, frame.started);
    await writeFrame(socket, frame.stderr, Buffer.from('command stderr\n'));
    await writeFrame(socket, frame.exit, { code: requests.length === 1 ? 3 : 69, signal: null });
  });

  const failed = await runSandbox(t, f, 'sh', '-c', 'exit 3');
  assert.equal(failed.code, 3);
  const [childError, hint] = failed.stderr.trimEnd().split('\n');
  assert.equal(childError, 'command stderr');
  assert.ok(hint.startsWith('zylos-exec: ') && hint.includes(f.share));
  const reservedStatus = await runSandbox(t, f, 'sh');
  assert.equal(reservedStatus.code, 69);
  assert.equal(reservedStatus.stderr, 'command stderr\n');
  const refused = await runSandbox(t, f, 'sh');
  assert.equal(refused.code, 69);
  assert.match(refused.stderr, /Fixture refused/);
  assert.ok(!refused.stderr.includes(f.share));
  assert.deepEqual(requests[0], { argv: ['sh', '-c', 'exit 3'], workdir: 'share' });

  const transaction = upgradeTransactionPath(f.root, 'sample');
  fs.mkdirSync(path.dirname(transaction), { mode: 0o700 });
  fs.writeFileSync(transaction, '{}', { mode: 0o600 });
  const blocked = await runSandbox(t, f, 'sh');
  assert.equal(blocked.code, UPGRADE_BLOCKED_EXIT, blocked.stderr);
  assert.ok(!blocked.stderr.includes(f.share));
  assert.equal(requests.length, 3);
});

test('Host exec requires the command separator before creating the share or spawning', t => {
  const f = fixture(t);
  const result = run(f, ['sample', process.execPath, '-e', 'console.log("ran")']);
  assert.equal(result.status, 125, result.stderr);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /^zylos-exec: Usage: zylos component exec/);
  assert.equal(fs.existsSync(f.share), false);
});

test('Host exec forwards SIGTERM and waits for the child to exit', { timeout: 5000 }, async t => {
  const f = fixture(t);
  const child = spawn(process.execPath, [cli, 'component', 'exec', 'sample', '--', process.execPath, '-e', `
    const timer = setTimeout(() => { process.exitCode = 99; }, 3500);
    process.once('SIGTERM', () => {
      clearTimeout(timer);
      setImmediate(() => { console.log('received'); process.exitCode = 42; });
    });
    console.log('ready');
  `], { env: f.env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
  const done = once(child, 'close');
  t.after(() => child.kill('SIGTERM'));
  const ready = await Promise.race([once(child.stdout, 'data'), done.then(() => [])]);
  assert.equal(ready[0]?.trim(), 'ready');
  child.kill('SIGTERM');
  assert.deepEqual(await done, [42, null]);
  assert.equal(output, 'ready\nreceived\n');
  const signaled = run(f, ['sample', '--', process.execPath, '-e', 'process.kill(process.pid, "SIGTERM")']);
  assert.equal(signaled.status, 128 + os.constants.signals.SIGTERM);
  assert.equal(signaled.stderr, 'zylos-exec: If the command uses files, put them in ' + f.share + ' and pass only their filenames.\n');
});

test('Host exec refuses an active sandbox switch and allows a finished switch or an upgrade', async t => {
  const { begin, advance } = await import('../sandbox/component-operation.js');
  const f = fixture(t);
  const name = 'sample';
  const args = [name, '--', process.execPath, '-e', 'console.log("started")'];
  begin(f.root, name, { kind: 'switch', opId: 'switch-test', phase: 'preparing' });
  const blocked = run(f, args);
  assert.equal(blocked.status, UPGRADE_BLOCKED_EXIT);
  assert.equal(blocked.stdout, '');
  assert.match(blocked.stderr, /switching to sandbox mode/);
  advance(f.root, name, 'switch-test', { phase: 'failed', rollback: 'succeeded' });
  assert.equal(run(f, args).stdout, 'started\n');
  begin(f.root, name, { kind: 'upgrade', opId: 'upgrade-test', phase: 'preparing' });
  assert.equal(run(f, args).stdout, 'started\n');
});

test('structured sandbox execution reports job exits, refusals, disconnects and upgrade blocks', { timeout: 8000 }, async t => {
  const f = fixture(t, { sandbox: true });
  declareBin(f, 'run.sh');
  fs.writeFileSync(path.join(f.skillDir, 'run.sh'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  let response = 'refused';
  await executionSocket(t, f, async socket => {
    await readFrames(socket).next();
    if (response === 'refused') {
      await writeFrame(socket, frame.rejected, { message: 'Service refused the command' });
    } else {
      await writeFrame(socket, frame.started);
      if (response === 'job') await writeFrame(socket, frame.exit, { code: 69, signal: null });
      else socket.end();
    }
  });
  for (const [expected, exitCode] of [
    ['refused', 69], ['unknown', 137], ['job', 69], ['upgrade', UPGRADE_BLOCKED_EXIT],
  ]) {
    response = expected;
    if (expected === 'upgrade') {
      const transaction = upgradeTransactionPath(f.root, 'sample');
      fs.mkdirSync(path.dirname(transaction), { mode: 0o700 });
      fs.writeFileSync(transaction, '{}', { mode: 0o600 });
    }
    const child = spawn(process.execPath, [cli, 'component', 'exec', '--declared', '--schedule-result',
      'sample', '--', 'demo-cli'], {
      env: f.env, stdio: ['ignore', 'ignore', 'ignore', 'pipe'], timeout: 3500, killSignal: 'SIGKILL',
    });
    const closed = once(child, 'close');
    t.after(async () => {
      child.kill('SIGKILL');
      await closed;
    });
    let result = '';
    child.stdio[3].setEncoding('utf8').on('data', chunk => {
      if (result.length <= 128) result += chunk;
    });
    const [code, signal] = await closed;
    assert.equal(signal, null);
    assert.equal(code, exitCode);
    assert.equal(result, JSON.stringify({ source: expected }) + '\n');
  }
});
