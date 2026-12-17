import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { describe, it } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkHostComponentSend } from '../c4-send-host-check.js';
import { assertIsolatedTestHome } from '../../../../cli/lib/test-home-guard.js';

const CLI_PATH = fileURLToPath(new URL('../c4-send.js', import.meta.url));
const RUN_ID = '0f0e0d0c-0b0a-4908-8706-050403020100';

function checker(t, resolve = value => ({ name: value, profileError: null })) {
  const logged = [];
  const warned = [];
  const run = (args, options = {}) => checkHostComponentSend(args, {
    env: { ZYLOS_COMPONENT: 'demo' }, isTTY: false,
    load: async () => ({ resolveHostComponent: resolve }),
    log: entry => logged.push(entry), warn: line => warned.push(line), ...options,
  });
  return { run, logged, warned };
}

describe('host component send rule', () => {
  it('matches the sandbox gateway: only an external send through its own channel passes', async t => {
    const { run, logged, warned } = checker(t);
    await run(['demo', 'endpoint']);
    assert.deepEqual(logged, []);
    assert.deepEqual(warned, []);
    for (const [args, kind, channel] of [
      [['other', 'endpoint'], 'external', 'other'],
      [['internal', 'openmax:group'], 'external', 'internal'],
      [['void', 'endpoint'], 'void', 'void'],
      [['--absorbed-reply', RUN_ID, '7'], 'absorbed', null],
      [['demo', 'endpoint', 'text', 'extra', '--group'], 'invalid', null],
    ]) {
      logged.length = 0;
      await run(args);
      assert.deepEqual(logged, [{ component: 'demo', kind, channel }], args.join(' '));
    }
    assert.match(warned[0], /CROSS_CHANNEL_FORBIDDEN \(not enforced\)/);
  });

  it('refuses a violation when enforcement is on', async t => {
    const { run, logged } = checker(t);
    await assert.rejects(run(['other', 'endpoint'], { enforce: true }), { code: 'CROSS_CHANNEL_FORBIDDEN' });
    assert.deepEqual(logged, []);
    await run(['demo', 'endpoint'], { enforce: true });
  });

  it('leaves calls without an identity alone and never loads the resolver', async t => {
    for (const env of [{}, { ZYLOS_COMPONENT: '' }]) {
      const result = await checkHostComponentSend(['other', 'endpoint'], {
        env, load: () => { throw new Error('loaded'); }, log: () => assert.fail('logged'),
      });
      assert.equal(result, null);
    }
  });

  it('refuses when the identity cannot be resolved or the resolver cannot be loaded', async t => {
    const invalid = () => { throw Object.assign(new Error('not installed'), { code: 'COMPONENT_IDENTITY_INVALID' }); };
    await assert.rejects(checker(t, invalid).run(['demo', 'endpoint']), { code: 'COMPONENT_IDENTITY_INVALID' });
    await assert.rejects(checkHostComponentSend(['demo', 'endpoint'], {
      env: { ZYLOS_COMPONENT: 'demo' }, load: async () => { throw new Error('missing module'); },
    }), { code: 'COMPONENT_IDENTITY_INVALID' });
  });
});

describe('host component send check with the Core resolver', () => {
  // Delivery through a component whose profile is broken is refused later by the sandbox runner, with or without
  // an identity; this check itself must not refuse it, so the profile error never turns into an identity error.
  it('accepts a component with a broken profile and still applies the channel rule', async () => {
    assertIsolatedTestHome();
    const root = process.env.ZYLOS_DIR;
    fs.mkdirSync(path.join(root, '.zylos'), { recursive: true });
    fs.writeFileSync(path.join(root, '.zylos', 'components.json'), JSON.stringify({ demo: { version: '1.0.0' } }));
    const profiles = path.join(root, 'sandbox', 'profiles', 'components');
    fs.mkdirSync(profiles, { recursive: true, mode: 0o700 });
    fs.chmodSync(profiles, 0o700);
    fs.writeFileSync(path.join(profiles, 'demo.json'), '{broken');
    const logged = [];
    const options = { env: { ZYLOS_COMPONENT: 'demo' }, log: entry => logged.push(entry), warn: () => {} };
    const identity = await checkHostComponentSend(['demo', 'endpoint'], options);
    assert.equal(identity.name, 'demo');
    assert.ok(identity.profileError);
    assert.deepEqual(logged, []);
    await checkHostComponentSend(['other', 'endpoint'], options);
    assert.deepEqual(logged, [{ component: 'demo', kind: 'external', channel: 'other' }]);
  });
});

// End to end through the real c4-send.js and the Core identity resolver.
function instance(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'c4-host-send-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.zylos'), { recursive: true });
  const channel = name => {
    const dir = path.join(root, '.claude', 'skills', name, 'scripts');
    fs.mkdirSync(dir, { recursive: true });
    const sent = path.join(root, `${name}-sent.json`);
    fs.writeFileSync(path.join(dir, 'send.js'),
      `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(sent)}, JSON.stringify(process.argv.slice(2)));`);
    return sent;
  };
  const install = components => fs.writeFileSync(path.join(root, '.zylos', 'components.json'), JSON.stringify(components));
  const send = (args, component) => {
    const env = { ...process.env, ZYLOS_DIR: root, HOME: root };
    delete env.ZYLOS_COMPONENT;
    delete env.ZYLOS_SESSION_GROUP;
    if (component !== undefined) env.ZYLOS_COMPONENT = component;
    return spawnSync(process.execPath, [CLI_PATH, ...args, '--stdin'], { env, input: 'hello', encoding: 'utf8', timeout: 15000 });
  };
  const logFile = path.join(root, 'activity-monitor', 'cross-channel-sends.log');
  const rows = () => {
    const db = path.join(root, 'comm-bridge', 'c4.db');
    if (!fs.existsSync(db)) return 0;
    const out = spawnSync(process.execPath, [fileURLToPath(new URL('../c4-db.js', import.meta.url)), 'recent', '50'],
      { env: { ...process.env, ZYLOS_DIR: root, HOME: root }, encoding: 'utf8' });
    return JSON.parse(out.stdout.split('\n').filter(line => !line.startsWith('[C4-DB]')).join('\n')).length;
  };
  return { root, channel, install, send, logFile, rows };
}

describe('c4-send for host components', () => {
  it('delivers through the own channel without a warning', t => {
    const { channel, install, send, logFile } = instance(t);
    const sent = channel('demo');
    install({ demo: { version: '1.0.0' } });
    const result = send(['demo', 'endpoint'], 'demo');
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(fs.readFileSync(sent, 'utf8')), ['endpoint', 'hello']);
    assert.doesNotMatch(result.stderr, /CROSS_CHANNEL_FORBIDDEN/);
    assert.equal(fs.existsSync(logFile), false);
  });

  it('still delivers through another channel but reports and logs it', t => {
    const { channel, install, send, logFile } = instance(t);
    const sent = channel('other');
    channel('demo');
    install({ demo: { version: '1.0.0' }, other: { version: '1.0.0' } });
    const result = send(['other', 'endpoint'], 'demo');
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(fs.readFileSync(sent, 'utf8')), ['endpoint', 'hello']);
    assert.match(result.stderr, /CROSS_CHANNEL_FORBIDDEN \(not enforced\): component=demo kind=external channel="other"/);
    const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n');
    assert.equal(lines.length, 1);
    assert.deepEqual(JSON.parse(lines[0].replace(/^\[[^\]]+\] /, '')), { component: 'demo', kind: 'external', channel: 'other' });
    assert.doesNotMatch(lines[0], /endpoint|hello/);
  });

  it('refuses an unresolvable identity before recording or delivering', t => {
    const { channel, install, send, root, rows } = instance(t);
    const sent = channel('demo');
    install({ other: { version: '1.0.0' } });
    let result = send(['demo', 'endpoint'], 'demo');
    assert.equal(result.status, 1);
    assert.match(result.stderr, /COMPONENT_IDENTITY_INVALID/);
    fs.writeFileSync(path.join(root, '.zylos', 'components.json'), '{not json');
    result = send(['demo', 'endpoint'], 'demo');
    assert.equal(result.status, 1);
    assert.match(result.stderr, /COMPONENT_IDENTITY_INVALID/);
    assert.equal(fs.existsSync(sent), false);
    assert.equal(rows(), 0);
  });

  it('leaves sends without a component identity unchanged', t => {
    const { channel, send, logFile } = instance(t);
    const sent = channel('other');
    const result = send(['other', 'endpoint']);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.existsSync(sent), true);
    assert.equal(fs.existsSync(logFile), false);
  });
});
