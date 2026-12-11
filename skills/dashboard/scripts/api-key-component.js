import { loadCoreModule } from '../../comm-bridge/scripts/router/core-modules.js';
import { notifyOwner } from '../../comm-bridge/scripts/c4-owner-alert.js';

export const ENFORCE_COMPONENT_KEY_REFUSAL = false;

export async function resolveApiKeyComponent(command, {
  env = process.env, enforce = ENFORCE_COMPONENT_KEY_REFUSAL, load = loadCoreModule,
} = {}) {
  if (!['generate', 'set-scope', 'rotate'].includes(command) || !Object.hasOwn(env, 'ZYLOS_COMPONENT')) return null;
  const { resolveHostComponent } = await load('sandbox/host-component.js');
  const component = resolveHostComponent(env.ZYLOS_COMPONENT);
  if (!component) throw new Error('Component identity could not be resolved.');
  if (enforce) throw new Error(`Component ${component.name} cannot run api-key.js ${command}.`);
  return component.name;
}

export async function notifyApiKeyComponent(component, command, name, {
  load = loadCoreModule, notice = notifyOwner, warn = console.error,
} = {}) {
  if (!component) return;
  try {
    const { readZylosConfigOrThrow } = await load('config.js');
    const sent = await notice(`Component ${component} ran api-key.js ${command} for key ${JSON.stringify(name)}.`, {
      readConfig: readZylosConfigOrThrow, log: warn,
    });
    if (!sent) warn('Could not send the Dashboard API key owner notice.');
  } catch {
    warn('Could not send the Dashboard API key owner notice.');
  }
}
