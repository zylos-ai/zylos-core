import test from 'node:test';
import assert from 'node:assert/strict';
import { attachCommand } from '../attach.js';

test('attach explains the selected Origin credential when it is waiting for authentication', async t => {
  const errors = [];
  t.mock.method(console, 'error', message => errors.push(message));
  const exit = t.mock.method(process, 'exit', () => {});
  const status = {
    view: 'multi',
    sessionMode: 'multi',
    origin: { presence: 'not_running' },
    originNeed: { inbound: 1, controls: 0, oldestAt: 100 },
    runtimeHealth: { claude: { health: 'ok' }, codex: { health: 'ok' } },
    readAt: 120_000,
  };
  Object.defineProperty(status, 'originHealthTarget', {
    value: {
      runtime: 'codex',
      credential: { id: 'fixture00001', name: 'Saved subscription', kind: 'login' },
      record: { health: 'auth_failed' },
    },
  });

  await attachCommand({
    resolve: () => ({ sessionGroup: 'origin', live: { tmuxName: 'origin' }, runtime: 'claude' }),
    exec: () => { throw new Error('no session'); },
    collect: () => status,
  });

  assert.equal(exit.mock.callCount(), 1);
  assert.equal(exit.mock.calls[0].arguments[0], 1);
  assert.match(errors.join('\n'), /Origin is waiting for codex \/ Saved subscription authentication/);
  assert.match(errors.join('\n'), /zylos credential add codex --replace fixture00001 --login/);
});
