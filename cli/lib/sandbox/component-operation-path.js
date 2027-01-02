import path from 'node:path';
import { validateSandboxName } from './profile-storage.js';

export function recordPath(root, name) {
  return path.join(root, 'sandbox/operations', validateSandboxName(name) + '.json');
}
