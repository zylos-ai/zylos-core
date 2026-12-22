import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const TEST_RUN_ROOT = 'ZYLOS_TEST_RUN_ROOT';

function within(root, directory) {
  const relative = path.relative(root, directory);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

// Fixtures can name a directory before creating it. Resolve every existing
// ancestor, including symlinks, before deciding where the fixture would land.
function resolveDirectory(directory) {
  if (fs.lstatSync(directory, { throwIfNoEntry: false })) return fs.realpathSync(directory);
  return path.join(resolveDirectory(path.dirname(directory)), path.basename(directory));
}

export function assertIsolatedTestHome() {
  // Node sets the context for isolated workers. The test flag and entry
  // filename also cover single-process runs and direct execution via node.
  const isNodeTest = process.env.NODE_TEST_CONTEXT !== undefined ||
    process.execArgv.includes('--test') ||
    /\.test\.[cm]?js$/.test(process.argv[1] ?? '');
  if (!isNodeTest) return;

  const root = process.env[TEST_RUN_ROOT];
  const home = process.env.HOME;
  const zylosDir = process.env.ZYLOS_DIR || (home && path.join(home, 'zylos'));
  try {
    if (!root || !path.isAbsolute(root)) throw new Error('missing test run root');
    const realRoot = fs.realpathSync(root);
    const realHome = fs.realpathSync(os.userInfo().homedir);
    if (within(realHome, realRoot) || within(realRoot, realHome)) {
      throw new Error('test run root overlaps the real home');
    }
    for (const [name, directory] of [['HOME', home], ['ZYLOS_DIR', zylosDir]]) {
      if (!directory || !path.isAbsolute(directory) || directory.split(path.sep).includes('..') ||
          !within(realRoot, resolveDirectory(path.normalize(directory)))) {
        throw new Error(`${name} must resolve inside the test run root`);
      }
    }
  } catch (cause) {
    throw new Error(`Unsafe Node test environment: ${cause.message}. Run node scripts/run-node-tests.js.`, { cause });
  }
}
