import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { previewComponentProfile } from '../cli/lib/sandbox/profile.js';
import { SKILLS_DIR } from '../skills/comm-bridge/scripts/c4-config.js';
import { close, getDb } from '../skills/comm-bridge/scripts/c4-db.js';

const worker = fileURLToPath(new URL('../cli/lib/sandbox/c4-host-worker.js', import.meta.url));

// Run via scripts/run-node-tests.js when changing outbound attachment handling or the
// sandbox send worker. Real worker -> sendExternal -> SQLite under the runner's private
// ZYLOS_DIR; the component sender then fails without bubblewrap, which is expected here.
// Run under a dedicated test system user with isolated HOME, ZYLOS_DIR, PM2_HOME and a
// short TMPDIR, TZ=Asia/Singapore. Verify the paths before running.
const recorder = fileURLToPath(new URL('./helpers/record-sender-spawn.js', import.meta.url));

// Both delivery modes: the sender's argv message, or the stdin packet's content.
for (const delivery of ['argv', 'stdin']) {
  test(`a sandboxed component sending through its gateway gets no host copy or rewritten path (${delivery})`, t => {
    t.after(close);
    const name = `fixture-${delivery}`;
    const root = path.resolve(SKILLS_DIR, '../..');
    const component = path.join(SKILLS_DIR, name);
    fs.mkdirSync(path.join(component, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(component, 'scripts/send.js'), '');
    if (delivery === 'stdin') fs.writeFileSync(path.join(component, 'SKILL.md'), `---\nname: ${name}\nc4:\n  delivery: stdin\n---\n`);
    const data = path.join(root, 'components', name);
    fs.mkdirSync(data, { recursive: true });
    const profiles = path.join(root, 'sandbox/profiles/components');
    fs.mkdirSync(profiles, { recursive: true, mode: 0o700 });
    const { profile } = previewComponentProfile(root, name, component);
    fs.writeFileSync(path.join(profiles, `${name}.json`), JSON.stringify({ ...profile, enabled: true }), { mode: 0o600 });
    const source = path.join(root, 'workspace', 'host-only.pdf');
    fs.mkdirSync(path.dirname(source), { recursive: true });
    fs.writeFileSync(source, 'host bytes');
    const record = path.join(root, `spawns-${delivery}.jsonl`);
    fs.rmSync(record, { force: true });

    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !['ZYLOS_SESSION_GROUP', 'ZYLOS_RUN_ID'].includes(key)));
    env.NODE_OPTIONS = `${env.NODE_OPTIONS ?? ''} --import=${pathToFileURL(recorder).href}`.trim();
    env.ZYLOS_TEST_SPAWN_RECORD = record;
    const message = `[MEDIA:file]${source}\ncaption`;
    const result = spawnSync(process.execPath, [worker, 'send', name], {
      input: JSON.stringify({ endpoint: 'peer', message }), encoding: 'utf8', timeout: 15000, env,
    });
    assert.ifError(result.error);

    const rows = getDb().prepare("SELECT content FROM conversations WHERE channel=? AND direction='out'").all(name);
    assert.deepEqual(rows.map(row => row.content), [message], 'the send reached the component launch');
    // What the sandboxed sender was started with: the runner's argument carries its argv.
    const spawns = fs.readFileSync(record, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.equal(spawns.length, 1, result.stderr);
    const launch = JSON.parse(spawns[0].args[1]);
    assert.equal(launch.args[0], '/zylos/component/scripts/send.js');
    const received = delivery === 'stdin' ? JSON.parse(spawns[0].stdin).content : launch.args.at(-1);
    assert.equal(received, message, 'the sender received the message unchanged');
    assert.equal(launch.args.length, delivery === 'stdin' ? 1 : 3);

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
}
