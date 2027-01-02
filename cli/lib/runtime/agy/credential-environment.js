import { ZYLOS_DIR } from '../../config.js';
import { launchEnvironment } from '../session-command.js';
import { env as runtimeEnv } from './models.js';

export function agyCredentialEnvironment({ env, root = ZYLOS_DIR } = {}) {
  return env ?? launchEnvironment(root, process.env, { runtimeEnv });
}
