import os from 'node:os';
import path from 'node:path';
import { SUPPORTED_RUNTIMES } from './descriptors.js';
import { launchEnvironment } from './session-command.js';

const runtimePaths = await Promise.all(SUPPORTED_RUNTIMES.map(async id => {
  const { protectedPaths } = await import(`./${id}/protected-paths.js`);
  return protectedPaths;
}));

export function runtimeProtectedPaths(root, processEnv = process.env) {
  const home = os.homedir();
  const launchEnv = root && launchEnvironment(root, processEnv);
  return runtimePaths.flatMap(protectedPaths => [
    ...protectedPaths({ home, env: processEnv, root: root ?? process.cwd() }),
    ...(launchEnv ? protectedPaths({ home: launchEnv.HOME || home, env: launchEnv, root }) : []),
  ]);
}
