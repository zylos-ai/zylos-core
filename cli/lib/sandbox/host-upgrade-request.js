import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { systemSendEnvironment } from '../../../skills/comm-bridge/scripts/c4-system-send-env.js';
import { ZYLOS_DIR } from '../config.js';
import { isLocked } from '../lock.js';
import { assertNoUpgrade } from '../upgrade-block.js';
import { rpcError } from './gateway-http.js';
import { hostComponentGrants, resolveHostComponent } from './host-component.js';
import { assertComponentAdmission } from './admission.js';

const worker = fileURLToPath(new URL('./host-upgrade-worker.js', import.meta.url));

export function authorizeHostUpgrade(value, root = ZYLOS_DIR) {
  const identity = resolveHostComponent(value, { root });
  if (!identity) throw rpcError(403, 'COMPONENT_IDENTITY_REQUIRED');
  if (!hostComponentGrants(identity, { root }).autoUpgrade) {
    throw rpcError(403, 'AUTO_UPGRADE_DISABLED');
  }
  assertComponentAdmission(root, identity.name);
  return identity.name;
}

export async function requestHostUpgrade(value, { root = ZYLOS_DIR, launch = spawn, checkLock = isLocked } = {}) {
  const name = authorizeHostUpgrade(value, root);
  assertNoUpgrade({ zylosDir: root });
  if (checkLock(name).locked) throw rpcError(409, 'UPGRADE_IN_PROGRESS');
  const opId = 'upgrade-' + randomUUID();
  const child = launch(process.execPath, [worker, name, opId], {
    cwd: root,
    env: systemSendEnvironment({ ...process.env, ZYLOS_DIR: root }),
    detached: true,
    stdio: 'ignore',
  });
  try {
    await once(child, 'spawn');
  } catch {
    throw rpcError(502, 'UPGRADE_REQUEST_FAILED');
  }
  child.unref();
  return { name, opId, phase: 'preparing' };
}
