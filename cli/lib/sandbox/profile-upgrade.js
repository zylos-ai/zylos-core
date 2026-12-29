import fs from 'node:fs';
import path from 'node:path';
import { repairDashboardGrants, validIdentifier } from '../../../skills/dashboard/public/js/wb/sandbox-profile.js';
import { notifyOwner } from '../../../skills/comm-bridge/scripts/c4-owner-alert.js';
import { assertComponentAdmission, withComponentAdmission } from './admission.js';
import { readZylosConfigOrThrow } from '../config.js';
import { detectConfigLockCapability, updateConfigWithLock } from '../config-lock.js';
import { readStoredComponentProfile, validateComponentProfile } from './profile.js';

export async function repairComponentProfiles(root, {
  notice = message => notifyOwner(message, { readConfig: readZylosConfigOrThrow, log: console.error }),
  log = console.error,
} = {}) {
  const directory = path.join(root, 'sandbox/profiles/components');
  let files;
  try { files = fs.readdirSync(directory); }
  catch (error) {
    if (error.code === 'ENOENT') return { status: 'skipped' };
    log(`Could not inspect sandbox profiles (${error.code || 'unknown error'})`);
    return;
  }
  const changes = [];
  for (const file of files.sort()) {
    const name = file.slice(0, -5);
    if (!file.endsWith('.json') || !validIdentifier(name)) continue;
    try {
      const removed = withComponentAdmission(root, name, () => {
        assertComponentAdmission(root, name);
        const stored = readStoredComponentProfile(root, name);
        const { profile, removed } = repairDashboardGrants(stored, { name });
        validateComponentProfile(profile, { root, name });
        if (removed.length) {
          const capability = detectConfigLockCapability();
          if (!capability) throw new Error('Sandbox profile write lock is unavailable');
          const configFile = path.join(directory, file);
          updateConfigWithLock({
            configFile, lockFile: configFile + '.lock', update: { set: { dashboardApi: profile.dashboardApi } },
          }, { capability });
        }
        return removed;
      });
      for (const { index, action, reason } of removed) {
        const message = `${name}: removed dashboardApi[${index}] (${action}): ${reason}`;
        changes.push(message);
        log(message);
      }
    } catch (error) {
      const reason = error.field ? `invalid field ${error.field}` : error.message;
      const recovery = error.mountDenied
        ? 'Remove the mount in Dashboard sandbox settings, save the profile, and restart the component.'
        : `Fix sandbox/profiles/components/${file} under the instance directory before retrying profile updates.`;
      const message = `Sandbox profile for ${name} needs review: ${reason}. ` + recovery;
      log(message);
      try { await notice(message); }
      catch { log(`Could not send sandbox profile notice for ${name}`); }
    }
  }
  return { status: 'done', message: changes.join('\n') };
}
