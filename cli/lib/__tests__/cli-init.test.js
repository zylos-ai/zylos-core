import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { COMPONENTS_FILE, CONFIG_FILE, SKILLS_DIR, ZYLOS_DIR } from '../config.js';
import { initCommand } from '../../commands/init.js';

test('init refuses corrupt before running any installation/auth stage', async t => {
  const previous = fs.existsSync(CONFIG_FILE) ? fs.readFileSync(CONFIG_FILE) : null;
  t.after(() => {
    if (previous === null) fs.rmSync(CONFIG_FILE, { force: true });
    else fs.writeFileSync(CONFIG_FILE, previous);
  });
  fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true });
  fs.writeFileSync(CONFIG_FILE, '{broken');
  const before = fs.readFileSync(CONFIG_FILE, 'utf8');
  await assert.rejects(() => initCommand(['--json', '-y']), error => error.code === 'CONFIG_UNREADABLE');
  assert.equal(fs.readFileSync(CONFIG_FILE, 'utf8'), before);
});


test('init upgrades existing older database data before proceeding and stops on upgrade failure', async t => {
  const { default: Database } = await import('../../../skills/comm-bridge/scripts/sqlite-driver.js');
  const scheduler = await import('../../../skills/scheduler/scripts/schema.js');
  const { migrateDatabase } = await import('../../../skills/comm-bridge/scripts/sqlite-schema.js');
  const { getCurrentVersion } = await import('../self-upgrade.js');
  const exitCode = process.exitCode;
  t.after(() => { process.exitCode = exitCode; });

  const driver = path.dirname(createRequire(import.meta.url).resolve('better-sqlite3/package.json'));
  const ownerDependencies = path.join(SKILLS_DIR, 'comm-bridge', 'node_modules');
  fs.mkdirSync(ownerDependencies, { recursive: true });
  fs.symlinkSync(driver, path.join(ownerDependencies, 'better-sqlite3'), 'dir');
  fs.mkdirSync(path.dirname(COMPONENTS_FILE), { recursive: true });
  fs.writeFileSync(COMPONENTS_FILE, '{}');
  const database = path.join(ZYLOS_DIR, 'scheduler', 'scheduler.db');
  fs.mkdirSync(path.dirname(database), { recursive: true });
  const releasedSchema = new URL('../../../skills/comm-bridge/scripts/__tests__/fixtures/migration-history/scheduler-v0.9.0-v1.sql', import.meta.url);
  const db = new Database(database);
  try { db.exec(fs.readFileSync(releasedSchema, 'utf8')); } finally { db.close(); }
  const original = fs.readFileSync(database);
  const calls = [];
  const withUpstream = () => calls.push('continue');
  const upgrade = options => {
    assert.deepEqual(options, { version: getCurrentVersion().version, skipConfirm: true });
    assert.deepEqual(fs.readFileSync(database), original);
    calls.push('upgrade');
  };

  await initCommand(['--yes'], { withUpstream, upgrade: options => { upgrade(options); return false; } });
  assert.equal(process.exitCode, 1);
  assert.deepEqual(calls, ['upgrade']);
  assert.deepEqual(fs.readFileSync(database), original);
  assert.equal(fs.existsSync(CONFIG_FILE), false);

  process.exitCode = exitCode;
  await initCommand(['--yes'], { withUpstream, upgrade: options => {
    upgrade(options);
    const writer = new Database(database);
    try { migrateDatabase(writer, scheduler); } finally { writer.close(); }
    return true;
  } });
  assert.deepEqual(calls, ['upgrade', 'upgrade', 'continue']);
  assert.equal(process.exitCode, exitCode);
});
