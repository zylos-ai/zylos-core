import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { previewComponentProfile } from '../cli/lib/sandbox/profile.js';
import { SKILLS_DIR } from '../skills/comm-bridge/scripts/c4-config.js';
import { close, getDb } from '../skills/comm-bridge/scripts/c4-db.js';

const worker = fileURLToPath(new URL('../cli/lib/sandbox/c4-host-worker.js', import.meta.url));

// Run via scripts/run-node-tests.js when changing outbound attachment handling or the
// sandbox send worker. Real worker -> sendExternal -> SQLite under the runner's private
// ZYLOS_DIR; the component sender then fails without bubblewrap, which is expected here.
// Run under a dedicated test system user with isolated HOME, ZYLOS_DIR, PM2_HOME and a
// short TMPDIR, TZ=Asia/Singapore. Verify the paths before running.
test('a sandboxed component sending through its gateway gets no host copy or rewritten path', t => {
  t.after(close);
  const root = path.resolve(SKILLS_DIR, '../..');
  const component = path.join(SKILLS_DIR, 'fixture');
  fs.mkdirSync(path.join(component, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(component, 'scripts/send.js'), '');
  const data = path.join(root, 'components', 'fixture');
  fs.mkdirSync(data, { recursive: true });
  const profiles = path.join(root, 'sandbox/profiles/components');
  fs.mkdirSync(profiles, { recursive: true, mode: 0o700 });
  const { profile } = previewComponentProfile(root, 'fixture', component);
  fs.writeFileSync(path.join(profiles, 'fixture.json'), JSON.stringify({ ...profile, enabled: true }), { mode: 0o600 });
  const source = path.join(root, 'workspace', 'host-only.pdf');
  fs.mkdirSync(path.dirname(source), { recursive: true });
  fs.writeFileSync(source, 'host bytes');

  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !['ZYLOS_SESSION_GROUP', 'ZYLOS_RUN_ID'].includes(name)));
  const message = `[MEDIA:file]${source}\ncaption`;
  const result = spawnSync(process.execPath, [worker, 'send', 'fixture'], {
    input: JSON.stringify({ endpoint: 'peer', message }), encoding: 'utf8', timeout: 15000, env,
  });
  assert.ifError(result.error);

  const rows = getDb().prepare("SELECT content FROM conversations WHERE channel='fixture' AND direction='out'").all();
  assert.deepEqual(rows.map(row => row.content), [message], 'the send reached the component launch');
  const found = [];
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else found.push(path.relative(data, file));
    }
  };
  walk(data);
  assert.equal(found.some(file => file.endsWith('host-only.pdf')), false, found.join(', '));
  assert.equal(fs.existsSync(path.join(data, '.c4-outbound')), false);
});
