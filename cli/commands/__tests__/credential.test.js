import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { mock } from 'node:test';
import * as api from '../../lib/credentials/api.js';
import { fixture as databaseFixture } from '../../../skills/comm-bridge/scripts/__tests__/c4-v2-test-helpers.js';

let dependencies;
mock.module('../../lib/credentials/api.js', { namedExports: {
  ...api,
  addCredential: input => api.addCredential(input, dependencies),
  listCredentials: input => api.listCredentials(input, dependencies),
  replaceCredential: input => api.replaceCredential(input, dependencies),
  setDefaultCredential: input => api.setDefaultCredential(input, dependencies),
  removeCredential: input => api.removeCredential(input, dependencies),
} });
const { credentialCommand } = await import('../credential.js');

for (const json of [false, true]) {
  test(`credential ${json ? 'JSON' : 'text'} output never contains key material or the full address`, async t => {
    const root = fs.mkdtempSync(path.join(process.env.ZYLOS_DIR, 'credential-command-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const { db } = databaseFixture(t);
    dependencies = { root, notify: async () => true, database: () => db, observe: () => ({ groups: [], groupsComplete: true }),
      readQuotas: async () => new Map() };
    t.mock.method(globalThis, 'fetch', async () => ({ status: 200 }));
    const address = 'https://fixture.invalid/private-path?key=fixture-query';
    const secrets = ['first fixture key material', 'short replacement'];
    const capture = async (args, secret) => {
      let stdout = '', stderr = '';
      const io = { stdout: { write: chunk => { stdout += chunk; } }, stderr: { write: chunk => { stderr += chunk; } } };
      const code = await credentialCommand([...args, ...(json ? ['--json'] : [])], { io, secretInput: () => secret });
      for (const value of [...secrets, 'private-path', 'fixture-query']) {
        assert.equal((stdout + stderr).includes(value), false);
      }
      assert.equal(code, 0, stderr || stdout);
      if (json) return JSON.parse(stdout).data;
      if (args[0] === 'list') return stdout;
      return JSON.parse(stdout);
    };
    const { id } = await capture(['add', 'codex', '--name', 'Fixture', '--kind', 'api-key', '--base-url', address], secrets[0]);
    await capture(['default', 'codex', id]);
    await capture(['add', 'codex', '--replace', id], secrets[1]);
    const window = usedPercent => ({ usedPercent, resetsAt: null });
    dependencies.readQuotas = async () => new Map([[id, { recordedAt: 123, live: true, fiveHour: window(10), pools: [
      { label: 'First', fiveHour: window(10) }, { label: 'Second', sevenDay: window(20) }, { label: 'Empty' },
    ] }]]);
    const list = await capture(['list', 'codex']);
    if (!json) {
      assert.match(list, /First: 5h 10% \| Second: 7d 20%/);
      assert.doesNotMatch(list, /Empty/);
    }
    if (json) {
      assert.equal(list.find(item => item.id === id).last4, null);
    }
    await capture(['default', 'codex', 'builtin']);
    await capture(['remove', 'codex', id]);
  });
}
