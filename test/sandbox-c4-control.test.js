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
test('sandbox control worker queues a notice for its own group with the acknowledgment the caller chose', t => {
  t.after(close);
  for (const component of ['fixture', 'other']) {
    mkdirSync(path.join(SKILLS_DIR, component), { recursive: true });
    registerChannelNamespace(component, component);
    insertConversation('in', component, 'fixture', 'known group', { groupName: 'group', status: 'failed' });
  }

  const content = 'Component maintenance is complete.';
  const enqueue = (group, options = {}) => spawnSync(process.execPath, [worker, 'control', 'fixture'], {
    input: JSON.stringify({ group, content, noAckSuffix: false, ackDeadline: null, ...options }),
    encoding: 'utf8', timeout: 5000,
  });
  const db = getDb();
  const count = () => db.prepare('SELECT count(*) AS count FROM control_queue').get().count;
  const row = id => db.prepare(`SELECT session_group, raw_content, content, priority, status,
    ack_deadline_at - created_at AS window FROM control_queue WHERE id = ?`).get(id);
  const rejected = (result, code) => {
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.match(result.stderr, new RegExp(code));
    assert.equal(count(), 0);
  };
  const queued = result => {
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    const { ok, id } = JSON.parse(result.stdout);
    assert.equal(ok, true);
    return id;
  };

  rejected(enqueue('other:group', { noAckSuffix: true }), 'SANDBOX_RPC_FAILED');
  // Without either option the agent must acknowledge, which needs a deadline, exactly as on the host.
  rejected(enqueue('fixture:group'), 'ACK_DEADLINE_REQUIRED');

  const plain = queued(enqueue('fixture:group', { noAckSuffix: true }));
  assert.deepEqual(row(plain), {
    session_group: 'fixture:group', raw_content: content, content, priority: 3, status: 'pending', window: null,
  });

  const acknowledged = queued(enqueue('fixture:group', { ackDeadline: 120 }));
  const stored = row(acknowledged);
  assert.match(stored.content, new RegExp(`^${content} ---- ack via: node \\S+c4-control\\.js ack --id ${acknowledged}$`));
  assert.deepEqual({ ...stored, content: undefined }, {
    session_group: 'fixture:group', raw_content: content, content: undefined, priority: 3, status: 'pending', window: 120,
  });
  // The identical pending notice above is superseded by the newer one, as on the host.
  assert.equal(row(plain).status, 'superseded');

  const both = queued(enqueue('fixture:group', { noAckSuffix: true, ackDeadline: 60 }));
  assert.deepEqual(row(both), {
    session_group: 'fixture:group', raw_content: content, content, priority: 3, status: 'pending', window: 60,
  });
});
