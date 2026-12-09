import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { SKILLS_DIR } from '../skills/comm-bridge/scripts/c4-config.js';
import { close, getDb, insertConversation, registerChannelNamespace } from '../skills/comm-bridge/scripts/c4-db.js';

const worker = fileURLToPath(new URL('../cli/lib/sandbox/c4-host-worker.js', import.meta.url));

// Run via scripts/run-node-tests.js when changing the sandbox control worker or C4 control insertion.
// Skip when neither area is affected. Coverage ends at authorization and queue insertion.
// Run under a dedicated test system user with isolated HOME, ZYLOS_DIR, PM2_HOME and a short TMPDIR.
// Use a private tmux socket, a dedicated test database and TZ=Asia/Singapore. Verify the paths
// and targets before running to keep the test and worker away from live resources.
test('sandbox control worker queues a plain notice for its own group without acknowledgment', t => {
  t.after(close);
  for (const component of ['fixture', 'other']) {
    mkdirSync(path.join(SKILLS_DIR, component), { recursive: true });
    registerChannelNamespace(component, component);
    insertConversation('in', component, 'fixture', 'known group', { groupName: 'group', status: 'failed' });
  }

  const content = 'Component maintenance is complete.';
  const enqueue = group => spawnSync(process.execPath, [worker, 'control', 'fixture'], {
    input: JSON.stringify({ group, content }), encoding: 'utf8', timeout: 5000,
  });
  const db = getDb();
  const denied = enqueue('other:group');
  assert.ifError(denied.error);
  assert.equal(denied.status, 1);
  assert.match(denied.stderr, /SANDBOX_RPC_FAILED/);
  assert.equal(db.prepare('SELECT count(*) AS count FROM control_queue').get().count, 0);

  const queued = enqueue('fixture:group');
  assert.ifError(queued.error);
  assert.equal(queued.status, 0, queued.stderr);
  const { ok, id } = JSON.parse(queued.stdout);
  assert.equal(ok, true);
  assert.deepEqual(db.prepare(`SELECT session_group, raw_content, content, priority, status, ack_deadline_at
    FROM control_queue WHERE id = ?`).get(id), {
    session_group: 'fixture:group', raw_content: content, content, priority: 3,
    status: 'pending', ack_deadline_at: null,
  });
});
