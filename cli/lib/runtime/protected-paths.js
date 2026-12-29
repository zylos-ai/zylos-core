import os from 'node:os';
import path from 'node:path';
import { SUPPORTED_RUNTIMES } from './descriptors.js';
// Upgrade admission can load the profile module before installing target dependencies.
let launchEnvironment;
let launchEnvironmentError;
try {
  ({ launchEnvironment } = await import('./session-command.js'));
} catch (error) {
  if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
  launchEnvironmentError = error;
}

const runtimePaths = await Promise.all(SUPPORTED_RUNTIMES.map(async id => {
  const { protectedPaths } = await import(`./${id}/protected-paths.js`);
  return protectedPaths;
}));

export function runtimeProtectedPaths(root, processEnv = process.env) {
  if (root && launchEnvironmentError) throw launchEnvironmentError;
  const home = os.homedir();
  const launchEnv = root && launchEnvironment(root, processEnv);
  return runtimePaths.flatMap(protectedPaths => [
    ...protectedPaths({ home, env: processEnv, root: root ?? process.cwd() }),
    ...(launchEnv ? protectedPaths({ home: launchEnv.HOME || home, env: launchEnv, root }) : []),
  ]);
}
