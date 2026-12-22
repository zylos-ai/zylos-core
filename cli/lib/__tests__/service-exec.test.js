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
import { execSocketName, prepareSandboxSocketDir, writeSandboxRun } from '../sandbox/run-record.js';
import { EXEC_UNAVAILABLE, runServiceExec } from '../sandbox/service-exec.js';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zx-'));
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
  return { root, add };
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

test('service execution selects only its verified permanent service and streams explicit EOF', async t => {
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

test('service execution checks identity and waits only for a running service', async t => {
  const { root, add } = fixture(t);
  add('stale');
  const options = command(root, 'fixture', []);
  const legacy = () => assert.fail('unverified service reached legacy execution');
  for (const status of ['exited', 'unverifiable']) {
    assert.equal(await runServiceExec(options, { verify: async () => ({ status }), stopped: async () => true, legacy }), EXEC_UNAVAILABLE);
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
    legacy: options => { assert.equal(options.command, 'fixture'); return 3; },
  }), 3);
  assert.equal(elapsed, 600);
});

async function request(socketPath, body) {
  const client = net.createConnection(socketPath);
  await once(client, 'connect');
  await writeFrame(client, frame.request, body);
  return client;
}

test('execution listener rejects extra fields and unavailable or symlinked shares', async t => {
  const { root, add } = fixture(t);
  const socket = add('service');
  const link = path.join(root, 'linked');
  fs.symlinkSync(root, link);
  await listener(t, socket, link);
  for (const fields of [{ env: {} }, { path: root }, { workdir: root }, { workdir: 'share' }]) {
    const client = await request(socket, { argv: ['fixture'], ...fields });
    try {
      const { value } = await readFrames(client).next();
      assert.equal(value.type, frame.rejected);
    } finally { client.destroy(); }
  }
  const disabled = add('without-share');
  await listener(t, disabled);
  const client = await request(disabled, { argv: ['/bin/true'], workdir: 'share' });
  try {
    const { value } = await readFrames(client).next();
    assert.equal(value.type, frame.rejected);
  } finally { client.destroy(); }
});

test('service bridge treats transport loss after a submitted request as uncertain', async t => {
  const { root, add } = fixture(t);
  const socket = add('service');
  const server = net.createServer(async connection => {
    for await (const message of readFrames(connection)) {
      assert.equal(message.type, frame.request);
      connection.destroy();
      break;
    }
  });
  server.listen(socket);
  await once(server, 'listening');
  fs.chmodSync(socket, 0o600);
  t.after(() => server.close());
  const unknown = () => 99;
  assert.equal(await runServiceExec(command(root, 'fixture', []), { verify: live, unknown }), 99);
});

test('stopping service drains active commands and rejects new requests', async t => {
  const { root, add } = fixture(t);
  const socket = add('service');
  const server = await listener(t, socket, root);
  const active = await request(socket, { argv: ['cat'], workdir: 'share' });
  t.after(() => active.destroy());
  const messages = readFrames(active);
  assert.equal((await messages.next()).value.type, frame.started);
  let drained = false;
  const stopped = server.stop().then(() => { drained = true; });

  const next = await request(socket, { argv: ['cat'], workdir: 'share' });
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

test('disconnect terminates the command process group before stdin reaches EOF', { timeout: 5000 }, async t => {
  const { root, add } = fixture(t);
  const socket = add('service');
  await listener(t, socket, root);
  const client = await request(socket, {
    argv: ['/bin/sh', '-c', 'trap "echo terminated > stopped; exit" TERM; echo ready; read input; echo completed > stopped'],
    workdir: 'share',
  });
  t.after(() => client.destroy());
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
});
