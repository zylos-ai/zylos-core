import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { replaceCredential } from '../credentials/api.js';
import { credentialDirectory, readCredentialMeta } from '../credentials/store.js';

test('replacement timestamps the credential after verification with the saved address', async t => {
  const root = fs.mkdtempSync(path.join(process.env.ZYLOS_DIR, 'credential-api-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const id = 'fixture00001';
  const runtime = 'codex';
  const dir = credentialDirectory(root, id);
  fs.mkdirSync(dir, { recursive: true });
  const old = {
    v: 1, id, runtime, kind: 'api-key', name: 'Fixture',
    rev: '1111111111111111', baseUrl: 'https://fixture.invalid/v1',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(old));
  fs.writeFileSync(path.join(dir, 'secret'), 'old fixture material');
  let clock = Date.parse('2026-01-01T00:01:00.000Z');
  const verifiedAt = clock + 3000;
  let verified;
  const result = await replaceCredential({ id, runtime, secret: 'new fixture material' }, {
    root, now: () => clock, observe: async () => ({ groups: [], groupsComplete: true }),
    runtimeFor: async () => ({ credentials: { async verify(credential) {
      verified = { baseUrl: credential.baseUrl, secret: credential.secret };
      clock = verifiedAt;
      return { ok: true };
    } } }),
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(verified, { baseUrl: old.baseUrl, secret: 'new fixture material' });
  const meta = readCredentialMeta(root, id);
  assert.ok(Date.parse(meta.updatedAt) >= verifiedAt);
  assert.notEqual(meta.rev, old.rev);
  assert.equal(meta.baseUrl, old.baseUrl);
});
