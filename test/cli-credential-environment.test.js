import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { getRuntime } from '../cli/lib/runtime/index.js';

// Run for CLI startup or credential environment changes. Skip for unrelated
// command handlers. Use a dedicated test OS user and never access live resources.
// This test creates its own temporary home, CLI stub and private instance directory
// for the monitor socket. It uses no real account, network or running services.
test('CLI login drops saved session overrides and preserves the local environment otherwise', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'auth-cli-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = {
    HOME: path.join(root, 'home'), ZYLOS_DIR: path.join(root, 'zylos'),
    PM2_HOME: path.join(root, 'pm2'), TMPDIR: path.join(root, 'tmp'), TMUX_TMPDIR: path.join(root, 'tmp'),
    PATH: path.join(root, 'bin'), TZ: 'Asia/Singapore',
    CODEX_HOME: path.join(root, 'custom'), ANTHROPIC_API_KEY: 'other-engine-fixture',
  };
  for (const dir of [env.HOME, env.ZYLOS_DIR, env.PM2_HOME, env.TMPDIR, env.PATH, env.CODEX_HOME]) {
    fs.mkdirSync(dir, { mode: 0o700 });
  }
  const runtime = 'codex';
  const keys = (await getRuntime(runtime)).credentials.envKeys;
  const record = path.join(root, 'login.json');
  fs.writeFileSync(path.join(env.PATH, runtime), `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
if (process.argv[3] === 'status') {
  console.error('Logged in using ChatGPT');
} else {
  const keys = ${JSON.stringify(keys)};
  const home = process.env.CODEX_HOME || path.join(process.env.HOME, '.codex');
  fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify({
    home, present: keys.filter(key => Object.hasOwn(process.env, key)), other: process.env.ANTHROPIC_API_KEY,
  }));
}
`, { mode: 0o700 });

  const cli = path.resolve(import.meta.dirname, '../cli/zylos.js');
  const overrides = Object.fromEntries(keys.map(key => [key, 'fixture']));
  const saved = JSON.stringify({ runtime, credential: 'fixture00001' });
  const builtin = JSON.stringify({ runtime, credential: 'builtin' });
  for (const config of [saved, builtin, undefined]) {
    const session = config ? { ZYLOS_MODEL_CONFIG: config } : {};
    const child = spawnSync(process.execPath, [cli, 'auth', runtime], {
      env: { ...overrides, ...env, ...session }, cwd: root, encoding: 'utf8', timeout: 10_000,
    });
    assert.equal(child.status, 0, child.error?.message || child.stderr);
    const login = JSON.parse(fs.readFileSync(record, 'utf8'));
    fs.unlinkSync(record);
    assert.equal(login.home, config === saved ? path.join(env.HOME, '.codex') : env.CODEX_HOME);
    assert.deepEqual(login.present, config === saved ? [] : keys);
    assert.equal(login.other, env.ANTHROPIC_API_KEY);
  }
});
