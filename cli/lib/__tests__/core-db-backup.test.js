import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { checkCoreDbSnapshotDestination, CORE_DATABASES, retirePreviousCoreDbSnapshots } from '../core-db-backup.js';

const reserve = 64n * 1024n * 1024n;

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'snapshot-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('snapshot space uses database and WAL sizes and the migration-specific minimum', t => {
  const root = fixture(t);
  fs.mkdirSync(path.join(root, 'comm-bridge'));
  fs.writeFileSync(path.join(root, 'comm-bridge/c4.db'), Buffer.alloc(7));
  fs.writeFileSync(path.join(root, 'comm-bridge/c4.db-wal'), Buffer.alloc(6));
  const backup = path.join(root, '.backup');
  fs.mkdirSync(backup);

  for (const [needsMigration, required] of [[false, reserve + 17n], [true, reserve + 20n]]) {
    const check = available => checkCoreDbSnapshotDestination(root, {
      needsMigration,
      statfs(destination) {
        assert.equal(destination, backup);
        // Plenty of free blocks for root does not count toward bavail.
        const bsize = available % 2n === 0n ? 2n : 1n;
        return { bavail: available / bsize, bsize, bfree: required + reserve };
      },
    });
    const available = needsMigration ? reserve + 17n : required - 1n;
    assert.throws(() => check(available), new RegExp(`required ${required} bytes, available ${available} bytes`));
    check(required);
  }
});

test('snapshot space preflight rejects unavailable or invalid filesystem statistics', t => {
  const root = fixture(t);
  for (const statfs of [
    () => { throw new Error('statfs unavailable'); },
    () => ({ bavail: -1n, bsize: 1n }),
    () => ({ bavail: reserve, bsize: 0n }),
  ]) {
    assert.throws(
      () => checkCoreDbSnapshotDestination(root, { needsMigration: false, statfs }),
      new RegExp(`required ${reserve} bytes, available unknown`),
    );
  }
});

test('snapshot retirement uses complete manifests without reading database contents', t => {
  const root = fixture(t);
  const backup = path.join(root, '.backup/db');
  fs.mkdirSync(backup, { recursive: true });
  const databases = CORE_DATABASES.map(({ source, owner }) => ({
    source, status: 'backed_up', file: owner + '.db', bytes: 1,
    sha256: '0'.repeat(64), userVersion: 1, integrityCheck: 'ok',
  }));
  const current = {
    formatVersion: 3, function: 'core-self-upgrade-db', status: 'complete',
    id: 'current', createdAt: '2026-01-02T00:00:00.000Z', databases,
  };
  for (const [name, manifest] of [
    ['older', { ...current, id: 'older', createdAt: '2026-01-01T00:00:00.000Z' }],
    ['same-time', { ...current, id: 'same-time' }],
    ['current', current],
    ['newer', { ...current, id: 'newer', createdAt: '2026-01-03T00:00:00.000Z' }],
    ['different-id', { ...current, id: 'another-id' }],
    ['invalid-date', { ...current, id: 'invalid-date', createdAt: 'invalid' }],
    ['unrelated', null],
  ]) {
    const dir = path.join(backup, name);
    fs.mkdirSync(dir);
    if (manifest) fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
  }
  fs.writeFileSync(path.join(backup, 'older', databases[0].file), Buffer.from([1]));

  const spawn = t.mock.method(childProcess, 'spawnSync', () => assert.fail('snapshot retirement must not start a verification worker'));
  syncBuiltinESMExports();
  let result;
  try {
    result = retirePreviousCoreDbSnapshots({ zylosDir: root, manifest: current });
  } finally {
    spawn.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(spawn.mock.callCount(), 0);
  assert.deepEqual(fs.readdirSync(backup).sort(), ['current', 'different-id', 'invalid-date', 'newer', 'unrelated']);
  assert.deepEqual(result, { warnings: [], databaseTimings: [] });
});
