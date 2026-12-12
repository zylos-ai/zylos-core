import { loadCoreModule } from '../../comm-bridge/scripts/router/core-modules.js';
import { notifyOwner } from '../../comm-bridge/scripts/c4-owner-alert.js';
import { peerPlatform } from '../src/lib/peer-platform.js';

export const ENFORCE_COMPONENT_KEY_REFUSAL = true;

export async function resolveApiKeyComponent(command, {
  env = process.env, enforce = ENFORCE_COMPONENT_KEY_REFUSAL, load = loadCoreModule, platform = peerPlatform,
} = {}) {
  if (!['generate', 'set-scope', 'rotate'].includes(command) || !Object.hasOwn(env, 'ZYLOS_COMPONENT')) return null;
  const { resolveHostComponent } = await load('sandbox/host-component.js');
  const component = resolveHostComponent(env.ZYLOS_COMPONENT);
  if (!component) throw new Error('Component identity could not be resolved.');
  if (enforce && platform().ss) {
    throw new Error(`Component ${component.name} cannot run api-key.js ${command} to create or rotate keys or change their scope. Use the owner-granted permissions on the Dashboard socket.`);
  }
  return component.name;
}

export async function notifyApiKeyComponent(component, command, name, {
  load = loadCoreModule, notice = notifyOwner, warn = console.error,
} = {}) {
  const caller = component ? `Component ${component}` : 'A local program without a component identity';
  const compatibility = component ? ' This host cannot verify socket peers, so Core allowed the component operation.' : '';
  try {
    const { readZylosConfigOrThrow } = await load('config.js');
    const sent = await notice(`${caller} ran api-key.js ${command} for key ${JSON.stringify(name)}.${compatibility}`, {
      readConfig: readZylosConfigOrThrow,
    });
    if (!sent) warn('Could not send the Dashboard API key owner notice.');
  } catch {
    warn('Could not send the Dashboard API key owner notice.');
  }
}
