import path from 'node:path';
import { readComponentShards } from './component-hook-declarations.js';
import { removeLegacyComponentShards } from '../../skills/activity-monitor/scripts/shard-registry.js';

export async function syncSessionShards(zylosDir, sync, { upgradedComponent } = {}) {
  const failures = [];
  if (upgradedComponent !== undefined) {
    try {
      const { declarations } = readComponentShards(upgradedComponent, path.join(zylosDir, '.claude', 'skills'));
      const names = new Set(declarations.map(hook => hook.shard.name));
      if (names.size) removeLegacyComponentShards(zylosDir, upgradedComponent, names);
    } catch (error) {
      failures.push(`legacy shard cleanup: failed (${error.message}).`);
    }
  }

  try {
    sync ??= (await import('./sync-runtime-hooks.js')).syncRuntimeHooks;
    const result = await sync({ zylosDir, log: () => {} });
    if (!result) throw new Error('runtime hook synchronization stopped');
    const failed = Object.values(result).find(entry => entry?.error);
    if (failed) throw new Error(failed.error.message);
  } catch (error) {
    failures.push(`session shards sync: failed (${error.message}). Run zylos init or the Core hook sync script again.`);
  }
  return failures.length ? { success: false, message: failures.join(' ') } : { success: true };
}
