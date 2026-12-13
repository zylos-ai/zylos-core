import { notifyComponentUpgradeFailure } from '../../upgrade-failure.js';
import { notifyComponentUpgradeSuccess } from '../../upgrade-success.js';

const effects = {
  log() {},
  execute: async (_node, args) => {
    console.log(args.at(-1));
    return { stdout: '{"action":"queued"}' };
  },
};

if (process.argv[2] === 'success') {
  await notifyComponentUpgradeSuccess({ name: 'sample', current: '1.0.0', latest: '2.0.0' }, effects);
} else {
  await notifyComponentUpgradeFailure({ name: 'sample', code: 'FAILED' }, effects);
}
