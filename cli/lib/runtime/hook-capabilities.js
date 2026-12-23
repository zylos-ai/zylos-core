import { SUPPORTED_RUNTIMES } from './descriptors.js';

export { runtimeLauncherWrapsNative as launcherWrapsNative } from './descriptors.js';

/** Load the adapter members used by short-lived hook processes. */
export async function findHookCapabilities(id) {
  if (!SUPPORTED_RUNTIMES.includes(id)) return null;
  const { hookCapabilities } = await import(`./${id}/hook-capabilities.js`);
  return hookCapabilities;
}
