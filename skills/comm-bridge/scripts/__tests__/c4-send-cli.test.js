import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sendOwnerAlert } from '../c4-owner-alert.js';

const CLI_PATH = fileURLToPath(new URL('../c4-send.js', import.meta.url));
const DB_CLI_PATH = fileURLToPath(new URL('../c4-db.js', import.meta.url));

function cli(args, env = {}, input = undefined) {
  const result = spawnSync('node', [CLI_PATH, ...args], {
    env: { ...process.env, ...env },
    encoding: 'utf8',
    timeout: 5000,
    ...(input !== undefined ? { input } : {})
  });
  return { stdout: result.stdout, stderr: result.stderr, status: result.status };
}

function dbRecent(env, limit = 10) {
  const result = spawnSync('node', [DB_CLI_PATH, 'recent', String(limit)], {
    env: { ...process.env, ...env },
    encoding: 'utf8',
    timeout: 5000
  });
  // Skip the "[C4-DB] Database initialized" banner printed on first open.
  const json = result.stdout.split('\n').filter((line) => !line.startsWith('[C4-DB]')).join('\n');
  return JSON.parse(json);
}

function withTmpDir(fn) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'c4-send-cli-'));
  const env = { ZYLOS_DIR: tmpDir };
  try {
    return fn({ tmpDir, env });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Create a mock channel with a send.js script that writes args to a file
 * and exits 0.
 */
function setupMockChannel(tmpDir, channelName) {
  const skillDir = path.join(tmpDir, '.claude', 'skills', channelName, 'scripts');
  fs.mkdirSync(skillDir, { recursive: true });

  const sentFile = path.join(tmpDir, `${channelName}-sent.json`);
  // Mock send.js: writes received args to a file
  fs.writeFileSync(path.join(skillDir, 'send.js'), `
    import fs from 'fs';
    const args = process.argv.slice(2);
    fs.writeFileSync('${sentFile.replace(/'/g, "\\'")}', JSON.stringify(args));
    process.exit(0);
  `);

  return sentFile;
}

// -- basic send --

describe('c4-send basic', () => {
  it('refuses origin sending into another component before delivery or recording', () => {
    withTmpDir(({ tmpDir, env }) => {
      const sentFile = setupMockChannel(tmpDir, 'mock-channel');
      const result = cli(['mock-channel', 'endpoint1', 'Hello!'], { ...env, ZYLOS_SESSION_GROUP: 'origin' });
      assert.equal(result.status, 1);
      assert.match(result.stderr, /CROSS_SESSION_OUTBOUND/);
      assert.equal(fs.existsSync(sentFile), false);
      assert.deepEqual(dbRecent(env), []);
    });
  });
  it('sends message via mock channel with endpoint', () => {
    withTmpDir(({ tmpDir, env }) => {
      const sentFile = setupMockChannel(tmpDir, 'mock-channel');

      const { stdout, status } = cli(['mock-channel', 'endpoint1', 'Hello!'], env);
      assert.equal(status, 0);
      assert.ok(stdout.includes('Message sent via mock-channel'));

      const sent = JSON.parse(fs.readFileSync(sentFile, 'utf8'));
      assert.deepEqual(sent, ['endpoint1', 'Hello!']);
    });
  });

});

function setupHangingSender(t, onTerminate) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'c4-host-sender-'));
  const dir = path.join(root, '.claude/skills/mock-channel/scripts');
  const pidFile = path.join(root, 'sender.pid');
  const readPid = () => Number(fs.readFileSync(pidFile, 'utf8'));
  t.after(() => {
    try {
      if (fs.existsSync(pidFile)) process.kill(readPid(), 'SIGKILL');
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'send.js'), `
    import fs from 'node:fs';
    ${onTerminate ? `process.on('SIGTERM', () => { ${onTerminate} });` : ''}
    setInterval(() => {}, 1000);
    fs.writeFileSync(${JSON.stringify(pidFile + '.tmp')}, String(process.pid));
    fs.renameSync(${JSON.stringify(pidFile + '.tmp')}, ${JSON.stringify(pidFile)});
  `);
  return {
    env: { ...process.env, ZYLOS_DIR: root },
    target: { channel: 'mock-channel', endpoint: 'endpoint1' },
    readPid,
    async waitForStart() {
      for (let attempt = 0; attempt < 200; attempt++) {
        if (fs.existsSync(pidFile)) return readPid();
        await delay(10);
      }
      assert.fail('Mock sender did not start');
    },
  };
}

it('owner alert timeout reaps a hanging host sender', { timeout: 8000 }, async t => {
  const { env, target, readPid } = setupHangingSender(t);
  await assert.rejects(sendOwnerAlert(target, 'Hello', { env, signal: t.signal, timeout: 3000 }),
    { code: 'OWNER_NOTICE_SEND_UNKNOWN' });
  assert.throws(() => process.kill(readPid(), 0), { code: 'ESRCH' });
});

it('SIGTERM lets a host sender clean up and waits for it to exit', async t => {
  const { env, target, waitForStart } = setupHangingSender(t, 'setTimeout(() => process.exit(7), 50);');
  const child = spawn(process.execPath, [CLI_PATH, target.channel, target.endpoint], {
    env, stdio: ['pipe', 'ignore', 'ignore'], timeout: 5000, killSignal: 'SIGKILL',
  });
  const exited = once(child, 'close');
  child.stdin.end('Hello\n');
  const pid = await waitForStart();
  child.kill('SIGTERM');
  const result = await exited;
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  assert.deepEqual(result, [7, null]);
  assert.deepEqual(dbRecent(env).map(row => [row.status, row.delivery_action]), [['failed', 'send_failed']]);
});

// -- attachment line endings --

describe('c4-send attachment line endings', () => {
  const attachment = tmpDir => {
    const file = path.join(tmpDir, 'workspace', 'a.pdf');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'pdf');
    return `[MEDIA:file]${file}`;
  };

  it('accepts one heredoc line ending, LF or CRLF, after an attachment line', () => {
    for (const ending of ['', '\n', '\r\n']) {
      withTmpDir(({ tmpDir, env }) => {
        const sentFile = setupMockChannel(tmpDir, 'mock-channel');
        const line = attachment(tmpDir);
        const result = cli(['mock-channel', 'endpoint1'], env, line + ending);
        assert.equal(result.status, 0, JSON.stringify(ending) + result.stderr);
        assert.deepEqual(JSON.parse(fs.readFileSync(sentFile, 'utf8')), ['endpoint1', line]);
        assert.deepEqual(dbRecent(env).map(row => row.content), [line]);
      });
    }
  });

  it('refuses any other trailing whitespace on an attachment line before recording or sending', () => {
    for (const ending of [' ', '\t\n', ' \n', '\n\n', '\r\n\r\n', '\n ', '\r', '\r\r\n']) {
      withTmpDir(({ tmpDir, env }) => {
        const sentFile = setupMockChannel(tmpDir, 'mock-channel');
        const result = cli(['mock-channel', 'endpoint1'], env, attachment(tmpDir) + ending);
        assert.equal(result.status, 1, JSON.stringify(ending));
        assert.match(result.stderr, /MEDIA_FORMAT_INVALID/, JSON.stringify(ending));
        assert.equal(fs.existsSync(sentFile), false);
        assert.deepEqual(dbRecent(env), []);
      });
    }
  });

  it('keeps trimming a MEDIA-looking message on void and dashboard, which treat it as text', () => {
    withTmpDir(({ tmpDir, env }) => {
      const line = attachment(tmpDir);
      assert.equal(cli(['void', 'endpoint1'], { ...env, ZYLOS_SESSION_GROUP: 'origin' }, `${line} \n\n`).status, 0);
      assert.deepEqual(dbRecent(env).map(row => row.content), [line]);
    });
    withTmpDir(({ tmpDir, env }) => {
      const sentFile = setupMockChannel(tmpDir, 'dashboard');
      const result = cli(['dashboard', 'endpoint1'], env, '[MEDIA:file]/not/checked/here \n\n');
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(fs.readFileSync(sentFile, 'utf8')), ['endpoint1', '[MEDIA:file]/not/checked/here']);
    });
  });

  it('still trims trailing whitespace from a text message', () => {
    withTmpDir(({ tmpDir, env }) => {
      const sentFile = setupMockChannel(tmpDir, 'mock-channel');
      assert.equal(cli(['mock-channel', 'endpoint1'], env, 'Hello \n\n').status, 0);
      assert.deepEqual(JSON.parse(fs.readFileSync(sentFile, 'utf8')), ['endpoint1', 'Hello']);
    });
  });
});

// -- --attach --

describe('c4-send --attach', () => {
  // A mock channel that appends every send, so split delivery shows each part in order.
  const appendingChannel = (tmpDir, channelName) => {
    const dir = path.join(tmpDir, '.claude', 'skills', channelName, 'scripts');
    fs.mkdirSync(dir, { recursive: true });
    const log = path.join(tmpDir, `${channelName}-sent.jsonl`);
    fs.writeFileSync(path.join(dir, 'send.js'), `
      import fs from 'fs';
      fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + '\\n');
    `);
    return () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []);
  };
  const file = (tmpDir, name, body = 'data') => {
    const full = path.join(tmpDir, 'workspace', name);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
    return full;
  };

  it('sends files with no text from an empty stdin, one attachment line per file', () => {
    withTmpDir(({ tmpDir, env }) => {
      const sent = appendingChannel(tmpDir, 'mock-channel');
      const a = file(tmpDir, 'a.pdf');
      const b = file(tmpDir, 'b.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]));
      const result = cli(['mock-channel', 'endpoint1', '--attach', a, '--attach', b], env, '');
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(sent(), [['endpoint1', `[MEDIA:file]${a}`], ['endpoint1', `[MEDIA:image]${b}`]]);
      assert.deepEqual(dbRecent(env).map(row => row.content).sort(), [`[MEDIA:file]${a}`, `[MEDIA:image]${b}`]);
      assert.doesNotMatch(result.stderr, /Hint/);
    });
  });

  it('sends the stdin text first, then the files', () => {
    withTmpDir(({ tmpDir, env }) => {
      const sent = appendingChannel(tmpDir, 'mock-channel');
      const a = file(tmpDir, 'a.pdf');
      const result = cli(['mock-channel', 'endpoint1', '--attach', a], env, 'Here it is\n');
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(sent(), [['endpoint1', 'Here it is'], ['endpoint1', `[MEDIA:file]${a}`]]);
    });
  });

  it('refuses --attach on internal, void and with argv text, before recording or sending', () => {
    withTmpDir(({ tmpDir, env }) => {
      const sent = appendingChannel(tmpDir, 'mock-channel');
      const a = file(tmpDir, 'a.pdf');
      const cases = [
        [['internal', 'origin', '--attach', a], 'hi', /internal channel does not take --attach/],
        [['void', 'endpoint1', '--attach', a], 'hi', /void channel does not take --attach/],
        [['mock-channel', 'endpoint1', 'argv text', '--attach', a], undefined, /pass any message text on stdin/],
        [['mock-channel', 'endpoint1', '--attach'], 'hi', /Expected --attach <absolute path>/],
      ];
      for (const [args, input, reason] of cases) {
        const result = cli(args, { ...env, ZYLOS_SESSION_GROUP: 'origin' }, input);
        assert.equal(result.status, 1, args.join(' '));
        assert.match(result.stderr + result.stdout, /INVALID_ARGS/, args.join(' '));
        assert.match(result.stderr + result.stdout, reason, args.join(' '));
      }
      assert.deepEqual(sent(), []);
      assert.deepEqual(dbRecent(env), []);
    });
  });
});

// -- validation --

// -- void channel (#689) --

// -- failed channel --

describe('c4-send failed channel', () => {

  it('reports failure when channel script exits non-zero', () => {
    withTmpDir(({ tmpDir, env }) => {
      const skillDir = path.join(tmpDir, '.claude', 'skills', 'bad-channel', 'scripts');
      fs.mkdirSync(skillDir, { recursive: true });
      fs.writeFileSync(path.join(skillDir, 'send.js'), 'process.exit(1);');

      const { stdout, status } = cli(['bad-channel', '--stdin'], env, 'Hello');
      assert.equal(status, 1);
      assert.ok(stdout.includes('Failed to send'));
    });
  });
});
