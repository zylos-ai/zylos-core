import { parseSendArgs, sendError } from './c4-send-args.js';
import { loadCoreModule } from './router/core-modules.js';
import { logCrossChannelSend } from './c4-diagnostic.js';

// A host component may send only through its own channel, as in the sandbox gateway.
// While components that still send elsewhere are upgraded, a violation is logged and
// the message is still sent.
// Before turning enforcement on: arguments that cannot be parsed must still fail
// INVALID_ARGS, as in the sandbox gateway, not CROSS_CHANNEL_FORBIDDEN.
export const ENFORCE_OWN_CHANNEL = false;

function sendTarget(args, isTTY) {
  try {
    const { kind, channel = null } = parseSendArgs(args, { isTTY });
    return { kind, channel };
  } catch {
    // The sandbox gateway refuses arguments it cannot parse before sending anything.
    return { kind: 'invalid', channel: null };
  }
}

/**
 * Check a c4-send call made by a host component (ZYLOS_COMPONENT set).
 * Calls without a component identity (Agent, Core services, the owner) are unchanged.
 * An identity that cannot be resolved is refused; a broken profile does not matter here.
 */
export async function checkHostComponentSend(args, {
  env = process.env, isTTY = false, enforce = ENFORCE_OWN_CHANNEL,
  load = loadCoreModule, log = logCrossChannelSend, warn = console.error,
} = {}) {
  const value = env.ZYLOS_COMPONENT;
  if (value === undefined || value === '') return null;
  let identity;
  try {
    const { resolveHostComponent } = await load('sandbox/host-component.js');
    identity = resolveHostComponent(value);
  } catch (error) {
    throw sendError('COMPONENT_IDENTITY_INVALID',
      `Component identity ${JSON.stringify(value)} could not be resolved: ${error.message}`);
  }
  if (!identity) return null;
  const { kind, channel } = sendTarget(args, isTTY);
  if (kind === 'external' && channel === identity.name) return identity;
  if (enforce) {
    throw sendError('CROSS_CHANNEL_FORBIDDEN',
      `Component ${identity.name} may send only through its own channel`);
  }
  warn(`[C4] CROSS_CHANNEL_FORBIDDEN (not enforced): component=${identity.name} kind=${kind} channel=${JSON.stringify(channel)}`);
  log({ component: identity.name, kind, channel });
  return identity;
}
