import { executeRuntimeSwitch, runtimeCommand } from '../../../commands/runtime.js';
import { runtimeAuthFixture } from '../helpers/runtime-auth.js';

await runtimeCommand(process.argv.slice(2), {
  execute: (target, flags) => executeRuntimeSwitch(target, flags, {
    runtimeFor: runtimeAuthFixture,
    hooksReady: () => ({ ready: true }),
  }),
});
