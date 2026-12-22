import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import test from 'node:test';
import { componentServiceCommand } from '../sandbox/component-command.js';
import { startExecListener } from '../sandbox/exec-entry.mjs';
import { frame, readFrames, writeFrame } from '../sandbox/exec-protocol.mjs';
import { execSocketName, prepareSandboxSocketDir, readProcStat, writeSandboxRun } from '../sandbox/run-record.js';
import { EXEC_UNAVAILABLE, runServiceExec } from '../sandbox/service-exec.js';

function fixture(t, { background = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zx-'));
  const checkBackground = background ? trackBackground(t, root) : undefined;
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const add = (id, extras = {}) => {
    const socketDir = prepareSandboxSocketDir(root, id);
    const record = {
      id, state: 'running', kind: 'component', target: 'component:sample',
      bootId: 'test', pgid: 100, runnerPid: 100, runnerPidStartTime: '500',
      childPid: 101, childPidStartTime: '501', innerPid: 102, innerPidStartTime: '502',
      socketDir, profileHash: 'a'.repeat(64), startedAt: '2026-01-01T00:00:00.000Z', lastError: null,
      ...extras,
    };
    writeSandboxRun(root, record);
    return path.join(socketDir, execSocketName);
  };
  return { root, add, checkBackground };
}

async function listener(t, socketPath, share) {
  const server = await startExecListener({ path: socketPath }, { ...process.env, HOME: '/component-home' }, share);
  fs.chmodSync(socketPath, 0o600);
  t.after(() => server.close());
  return server;
}

function streams(input = Buffer.alloc(0)) {
  const output = [];
  const errors = [];
  const collect = chunks => new Writable({ write(chunk, _, done) { chunks.push(chunk); done(); } });
  return {
    stdin: Readable.from(input.length ? [input] : []), stdout: collect(output), stderr: collect(errors),
    output: () => Buffer.concat(output), errors: () => Buffer.concat(errors).toString(),
  };
}

const live = async () => ({ status: 'live' });
const command = (root, program, args) => ({ root, name: 'sample', command: program, args, workdir: 'share' });

test('service execution selects only its verified permanent service and streams explicit EOF', { timeout: 5000 }, async t => {
  const { root, add } = fixture(t);
  const selected = add('selected', { role: 'service', profileHash: 'b'.repeat(64) });
  add('helper', { role: 'helper', startedAt: '2026-01-02' });
  add('upgrade', { role: 'service', opId: 'upgrade', startedAt: '2026-01-03' });
  add('other', { role: 'service', target: 'component:other', startedAt: '2026-01-04' });
  await listener(t, selected, root);
  const verify = async record => {
    assert.equal(record.id, 'selected');
    return live();
  };
  for (const size of [0, 1024 * 1024]) {
    const payload = Buffer.alloc(size, 131);
    const io = streams(payload);
    const status = await runServiceExec(command(root, '/bin/sh', ['-c', 'cat; pwd >&2; echo "$HOME" >&2; exit 1']), { ...io, verify });
    assert.equal(status, 1);
    assert.ok(io.output().equals(payload));
    assert.equal(io.errors(), root + '\n/component-home\n');
  }
  const io = streams(Buffer.from('input'));
  assert.equal(await runServiceExec(command(root, 'cat', []), { ...io, verify }), 0);
  assert.equal(io.output().toString(), 'input');
});

test('service execution checks identity and waits only for a running service', { timeout: 5000 }, async t => {
  const { root, add } = fixture(t);
  await listener(t, add('stale'), root);
  const marker = path.join(root, 'ran');
  const options = command(root, '/bin/sh', ['-c', ': > ran']);
  const legacy = () => assert.fail('unverified service reached legacy execution');
  for (const status of ['exited', 'unverifiable']) {
    assert.equal(await runServiceExec(options, {
      ...streams(), verify: async () => ({ status }), stopped: async () => true, legacy,
    }), EXEC_UNAVAILABLE);
    assert.equal(fs.existsSync(marker), false);
  }
  let elapsed = 0;
  const wait = async ms => { elapsed += ms; };
  assert.equal(await runServiceExec(options, {
    verify: async () => ({ status: 'exited' }), stopped: async () => false, now: () => elapsed, wait, legacy,
  }), EXEC_UNAVAILABLE);
  assert.equal(elapsed, 10000);

  elapsed = 0;
  assert.equal(await runServiceExec({ ...options, workdir: 'component' }, {
    verify: async record => ({ status: record.id === 'fresh' ? 'live' : 'exited' }),
    stopped: async () => false, now: () => elapsed,
    wait: async ms => { await wait(ms); if (elapsed === 600) add('fresh', { startedAt: '2026-01-02' }); },
    legacy: received => { assert.equal(received.command, options.command); return 3; },
  }), 3);
  assert.equal(elapsed, 600);
});

async function request(t, socketPath, body) {
  const client = net.createConnection(socketPath);
  t.after(() => client.destroy());
  await once(client, 'connect');
  await writeFrame(client, frame.request, body);
  return client;
}

test('execution listener rejects extra fields and unavailable or symlinked shares', { timeout: 5000 }, async t => {
  const { root, add } = fixture(t);
  const share = path.join(root, 'share');
  fs.mkdirSync(share);
  const socket = add('with-share');
  await listener(t, socket, share);
  const argv = ['/bin/sh', '-c', ': > ran; : > "$1"', 'fixture', path.join(root, 'ran')];

  async function assertRejected(socketPath, fields) {
    const client = await request(t, socketPath, { argv, workdir: 'share', ...fields });
    try {
      const { value } = await readFrames(client).next();
      assert.equal(value.type, frame.rejected);
      assert.equal(fs.existsSync(path.join(root, 'ran')), false);
      assert.equal(fs.existsSync(path.join(share, 'ran')), false);
    } finally { client.destroy(); }
  }

  for (const fields of [{ env: {} }, { path: root }, { workdir: root }]) await assertRejected(socket, fields);
  const link = path.join(root, 'linked');
  fs.symlinkSync(share, link);
  const linked = add('with-link');
  await listener(t, linked, link);
  await assertRejected(linked, {});
  const disabled = add('without-share');
  await listener(t, disabled);
  await assertRejected(disabled, {});
});

test('share execution requires the original linked directory and resumes after service restart', { timeout: 5000 }, async t => {
  const { root, add } = fixture(t);
  const share = path.join(root, 'share');
  fs.mkdirSync(share);
  const socket = add('original');
  await listener(t, socket, share);
  const options = command(root, '/bin/sh', ['-c', ': > ran']);
  const fd = fs.openSync(share, 'r');
  t.after(() => fs.closeSync(fd));
  fs.rmdirSync(share);
  fs.mkdirSync(share);
  const marker = path.join(share, 'ran');

  const diagnostics = t.mock.method(console, 'error', () => {});
  assert.equal(await runServiceExec(options, { ...streams(), verify: live }), EXEC_UNAVAILABLE);
  assert.match(diagnostics.mock.calls[0].arguments[0], /Restart the component service/);
  assert.equal(fs.existsSync(marker), false);

  const lstat = fs.lstatSync;
  const stat = t.mock.method(fs, 'lstatSync', (file, args) =>
    file === share ? fs.fstatSync(fd, args) : lstat(file, args));
  try {
    assert.equal(await runServiceExec(options, { ...streams(), verify: live }), EXEC_UNAVAILABLE);
    assert.match(diagnostics.mock.calls[1].arguments[0], /Restart the component service/);
    assert.equal(fs.existsSync(marker), false);
  } finally {
    stat.mock.restore();
  }

  await listener(t, add('restarted', { startedAt: '2026-01-02' }), share);
  assert.equal(await runServiceExec(options, { ...streams(), verify: live }), 0);
  assert.ok(fs.statSync(marker).isFile());
});

test('service bridge treats transport loss after a submitted request as uncertain', { timeout: 5000 }, async t => {
  const { root, add } = fixture(t);
  const socket = add('service');
  const server = net.createServer(async connection => {
    for await (const message of readFrames(connection)) {
      assert.equal(message.type, frame.request);
      connection.destroy();
      break;
    }
  });
  t.after(() => server.close());
  server.listen(socket);
  await once(server, 'listening');
  fs.chmodSync(socket, 0o600);
  const unknown = () => 99;
  assert.equal(await runServiceExec(command(root, 'fixture', []), { verify: live, unknown }), 99);
});

test('stopping service drains active commands and rejects new requests', { timeout: 5000 }, async t => {
  const { root, add } = fixture(t);
  const socket = add('service');
  const server = await listener(t, socket, root);
  const active = await request(t, socket, { argv: ['cat'], workdir: 'share' });
  const messages = readFrames(active);
  assert.equal((await messages.next()).value.type, frame.started);
  let drained = false;
  const stopped = server.stop().then(() => { drained = true; });

  const next = await request(t, socket, { argv: ['cat'], workdir: 'share' });
  try {
    assert.equal((await readFrames(next).next()).value.type, frame.stopping);
  } finally { next.destroy(); }
  assert.equal(drained, false);
  await writeFrame(active, frame.eof);
  assert.equal((await messages.next()).value.type, frame.exit);
  await stopped;
  assert.equal(drained, true);
});

test('service command keeps the existing Host fallback', t => {
  const { root } = fixture(t);
  assert.equal(componentServiceCommand(root, 'sample', root, 'send.js'), null);
});

test('a draining service is replaced on restart and refused immediately on stop', { timeout: 5000 }, async t => {
  const { root, add } = fixture(t);
  const oldShare = path.join(root, 'old-share');
  const newShare = path.join(root, 'new-share');
  for (const share of [oldShare, newShare]) fs.mkdirSync(share);
  const socket = add('old');
  const server = await listener(t, socket, oldShare);
  const active = await request(t, socket, { argv: ['/bin/cat'], workdir: 'share' });
  const messages = readFrames(active);
  assert.equal((await messages.next()).value.type, frame.started);
  const draining = server.stop();
  const options = command(root, '/bin/sh', ['-c', ': > ran; pwd']);
  let elapsed = 0;
  const now = () => elapsed;
  const wait = async ms => { elapsed += ms; };
  const errors = t.mock.method(console, 'error', () => {});
  assert.equal(await runServiceExec(options, {
    ...streams(), verify: live, stopped: async () => true, now, wait,
  }), EXEC_UNAVAILABLE);
  assert.equal(elapsed, 0);
  assert.match(errors.mock.calls.at(-1)?.arguments[0] ?? '', /service is not running/i);
  errors.mock.restore();

  const io = streams();
  assert.equal(await runServiceExec(options, {
    ...io, verify: live, stopped: async () => false, now,
    wait: async ms => {
      await wait(ms);
      if (elapsed === 200) await listener(t, add('new', { startedAt: '2026-01-02' }), newShare);
    },
  }), 0);
  assert.equal(elapsed, 200);
  assert.equal(io.output().toString(), newShare + '\n');
  assert.equal(fs.existsSync(path.join(newShare, 'ran')), true);
  assert.equal(fs.existsSync(path.join(oldShare, 'ran')), false);
  await writeFrame(active, frame.eof);
  assert.equal((await messages.next()).value.type, frame.exit);
  await draining;
});

function trackBackground(t, root) {
  const marker = path.join(root, 'bg');
  function backgroundPid() {
    const pid = Number(fs.readFileSync(marker, 'utf8'));
    assert.ok(Number.isSafeInteger(pid) && pid > 1);
    return pid;
  }
  t.after(() => {
    if (!fs.existsSync(marker)) return;
    try { process.kill(backgroundPid(), 'SIGKILL'); }
    catch (error) { if (error.code !== 'ESRCH') throw error; }
  });
  return async () => {
    const pid = backgroundPid();
    for (let i = 0; i < 150; i++) {
      try {
        process.kill(pid, 0);
        // A container's PID 1 may leave terminated orphans as zombies.
        if (readProcStat(pid).state === 'Z') return;
      } catch (error) {
        if (error.code === 'ESRCH' || error.code === 'ENOENT') return;
        throw error;
      }
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail('Background process is still running');
  };
}

test('command exit ends background processes holding its output open', { timeout: 5000 }, async t => {
  const { root, add, checkBackground } = fixture(t, { background: true });
  await listener(t, add('service'), root);
  const io = streams();
  const options = command(root, '/bin/sh', ['-c', 'sleep 30 & echo $! > bg; echo done']);
  assert.equal(await runServiceExec(options, { ...io, verify: live }), 0);
  assert.equal(io.output().toString(), 'done\n');
  await checkBackground();
});

test('disconnect terminates the command process group before stdin reaches EOF', { timeout: 5000 }, async t => {
  const { root, add, checkBackground } = fixture(t, { background: true });
  const socket = add('service');
  await listener(t, socket, root);
  const client = await request(t, socket, {
    argv: ['/bin/sh', '-c', [
      'trap "echo terminated > stopped" TERM',
      '(trap "" TERM; echo ready; exec sleep 30) & echo $! > bg',
      'read input && echo completed > stopped',
      'wait',
    ].join('; ')],
    workdir: 'share',
  });
  const frames = readFrames(client);
  assert.equal((await frames.next()).value.type, frame.started);
  const { type, data } = (await frames.next()).value;
  assert.equal(type, frame.stdout);
  assert.equal(data.toString(), 'ready\n');
  client.destroy();
  const marker = path.join(root, 'stopped');
  for (let i = 0; i < 50 && !fs.existsSync(marker); i++) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(fs.readFileSync(marker, 'utf8'), 'terminated\n');
  await checkBackground();
});
