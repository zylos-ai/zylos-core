import assert from 'node:assert/strict';
import test from 'node:test';
import { validateProvides } from '../providers.js';

test('provides validates the supported protocol, loopback ports and capabilities', () => {
  const valid = { protocol: 1, target: '127.0.0.1:65535', capabilities: ['stt', 'tts', 'infer'] };
  assert.deepEqual(validateProvides({ provides: valid }), valid);
  assert.equal(validateProvides({ type: 'provider' }), null);
  for (const patch of [{ protocol: '1' }, { protocol: 2 }, { target: 'localhost:0' },
    { target: 'localhost:65536' }, { target: 'localhost:123/path' }, { target: 'example.com:80' },
    { capabilities: ['invalid'] }, { capabilities: [] }, { capabilities: ['stt', 'stt'] }]) {
    assert.throws(() => validateProvides({ provides: { ...valid, ...patch } }), { code: 'INVALID_PROVIDES' });
  }
});
