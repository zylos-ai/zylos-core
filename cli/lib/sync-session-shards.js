import { syncRuntimeHooks } from './sync-runtime-hooks.js';

export async function syncSessionShards(zylosDir, sync = syncRuntimeHooks) {
  try {
    const result = await sync({ zylosDir, log: () => {} });
    if (!result) throw new Error('runtime hook synchronization stopped');
    const failed = Object.values(result).find(entry => entry?.error);
    if (failed) throw new Error(failed.error.message);
    return { success: true };
  } catch (error) {
    return {
      success: false,
      message: `session shards sync: failed (${error.message}). Run zylos init or the Core hook sync script again.`,
    };
  }
}
