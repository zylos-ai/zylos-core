import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { executeRuntimeSwitch, runtimeCommand } from '../../../commands/runtime.js';
import { runtimeAuthFixture } from '../helpers/runtime-auth.js';

writeFileSync(path.join(process.env.ZYLOS_DIR, 'AGENTS.md'), 'Fixture instructions\n');
const reason = process.argv[2];
const group = { sessionGroup: 'chat:fixture', status: 'restart_needed', runId: 'X', liveRuntime: 'claude', inherits: true };
let submissions = 0;
await runtimeCommand(['codex', '--yes', '--json', '--no-wait'], {
  execute: (target, flags) => executeRuntimeSwitch(target, flags, {
    read: () => ({ state: 'ok', config: { runtime: 'claude', session_mode: 'multi' } }),
    mode: () => ({ mode: 'multi' }),
    runtimeFor: runtimeAuthFixture,
    hooksReady: () => ({ ready: true }),
    guard() {},
    write: () => ({ previous: { runtime: 'claude' }, config: { runtime: 'codex', session_mode: 'multi' }, changed: true }),
    observe: () => ({ groups: [{ ...group }], groupsComplete: true, observationErrors: [] }),
    restart: ({ runId }) => {
      if (++submissions !== 1 || runId !== 'X') throw new Error('Only one request for X belongs in the foreground');
      return { status: 'not_restarted', reason };
    },
  }),
});
