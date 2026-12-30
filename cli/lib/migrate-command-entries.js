import fs from 'node:fs';
import path from 'node:path';
import { validIdentifier } from '../../skills/dashboard/public/js/wb/sandbox-profile.js';
import { readCommandRegistry, readComponentDeclarations, rebuildCommandEntries, recoveryHint, validateComponentRecord } from './bin-entries.js';
import { componentSkillDirectory } from './component-skill-directory.js';
import { updateComponentRegistry } from './components.js';

export function migrateCommandEntries(root) {
  let registry;
  try { registry = readCommandRegistry(root); }
  catch (error) {
    // Old installations with no registry have no registered links to migrate.
    if (error.code === 'ENOENT' && !fs.existsSync(path.join(root, 'bin'))) return;
    throw new Error(error.message + '. ' + recoveryHint, { cause: error });
  }
  const snapshots = [];
  for (const [component, record] of Object.entries(registry)) {
    validateComponentRecord(component, record);
    if (!validIdentifier(component) || record.commandBins !== undefined) continue;
    const directory = componentSkillDirectory(root, component, record);
    const { bins, reason } = readComponentDeclarations(directory, record);
    if (!reason) snapshots.push([component, { ...record, commandBins: bins ?? {} }]);
  }
  const set = Object.fromEntries(snapshots);
  if (Object.keys(set).length) {
    updateComponentRegistry({ set }, path.join(root, '.zylos/components.json'));
  }
  rebuildCommandEntries(root, { removeLegacyOnFailure: true });
}
