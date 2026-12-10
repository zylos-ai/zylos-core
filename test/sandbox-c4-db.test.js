import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { SKILLS_DIR } from '../skills/comm-bridge/scripts/c4-config.js';
import { close, registerChannelNamespace } from '../skills/comm-bridge/scripts/c4-db.js';

const worker = fileURLToPath(new URL('../cli/lib/sandbox/c4-host-worker.js', import.meta.url));
const hostDb = fileURLToPath(new URL('../skills/comm-bridge/scripts/c4-db.js', import.meta.url));

// Run via scripts/run-node-tests.js when changing the sandbox c4-db worker path or the host
// namespace and session-group commands. Coverage ends at the worker output for a gateway-approved request.
// Run under a dedicated test system user with isolated HOME, ZYLOS_DIR, PM2_HOME and a short TMPDIR.
// Use a private tmux socket, a dedicated test database and TZ=Asia/Singapore. Verify the paths
// and targets before running to keep the test and worker away from live resources.
test('sandbox c4-db worker resolves a renamed namespace with the host CLI output', t => {
  t.after(close);
  // Core renames this component's namespace when it assigns one; a guessed prefix would be wrong.
  const component = 'Fixture.App';
  mkdirSync(path.join(SKILLS_DIR, component), { recursive: true });
  mkdirSync(path.join(SKILLS_DIR, 'other'), { recursive: true });
  registerChannelNamespace('other', 'fixture-app');
  close();

  const sandbox = args => spawnSync(process.execPath, [worker, 'db', component],
    { input: JSON.stringify({ args }), encoding: 'utf8', timeout: 5000 });
  const host = args => spawnSync(process.execPath, [hostDb, ...args], { encoding: 'utf8', timeout: 5000 });
  const same = args => {
    const inside = sandbox(args);
    const outside = host(args);
    assert.ifError(inside.error);
    assert.ifError(outside.error);
    assert.deepEqual([inside.status, inside.stdout, inside.stderr], [outside.status, outside.stdout, outside.stderr], args.join(' '));
    return inside;
  };

  const missing = same(['session-group', component, '--session-group', 'dm-1']);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /SESSION_GROUP_NOT_FOUND/);

  const ensured = sandbox(['namespace', 'ensure', component, '--json']);
  assert.equal(ensured.status, 0, ensured.stderr);
  assert.deepEqual(JSON.parse(ensured.stdout).data, { componentName: component, namespace: 'fixture-app-2' });

  assert.deepEqual(JSON.parse(same(['namespace', 'get', component, '--json']).stdout).data, { componentName: component, namespace: 'fixture-app-2' });
  assert.equal(same(['session-group', component, '--session-group', 'dm-1']).stdout, 'fixture-app-2:dm-1\n');
  assert.equal(same(['session-group', component]).stdout, 'fixture-app-2\n');
});
