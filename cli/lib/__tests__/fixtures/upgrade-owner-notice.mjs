import { notifyComponentUpgradeFailure } from '../../upgrade-failure.js';

await notifyComponentUpgradeFailure({ name: 'sample', code: 'FAILED' }, {
  log() {},
  execute: async (_node, args) => {
    console.log(args.at(-1));
    return { stdout: '{"action":"queued"}' };
  },
});
