import { fileURLToPath } from 'node:url';
import { readZylosConfigOrThrow } from '../config.js';
import { rpcError } from './gateway-http.js';
import { controlGrant, resolveControlTarget } from './c4-group-scope.js';
import { dbArgs, parseDbArgs } from './c4-client/c4-db-client.mjs';
import { rewriteInboundAttachments } from './c4-inbound-media.js';
import { parseSendArgs } from '../../../skills/comm-bridge/scripts/c4-send-args.js';
import { systemSendEnvironment } from '../../../skills/comm-bridge/scripts/c4-system-send-env.js';
import { componentNotice } from '../../../skills/comm-bridge/scripts/component-notice.js';
import {
  notifyOwner as notifyConfiguredOwner, OWNER_NOTICE_SEND_UNKNOWN, sendOwnerAlert,
} from '../../../skills/comm-bridge/scripts/c4-owner-alert.js';

const worker = fileURLToPath(new URL('./c4-host-worker.js', import.meta.url));
// Sandboxed controls may ask for acknowledgment, with a deadline of at most one hour.
export const MAX_CONTROL_ACK_DEADLINE = 3600;
const CONTROL_KEYS = ['action', 'group', 'content', 'noAckSuffix', 'ackDeadline'];

function requireArgs(data) {
  if (!Array.isArray(data.args) || data.args.some(arg => typeof arg !== 'string' || arg.includes('\0'))) {
    throw rpcError(400, 'INVALID_SANDBOX_RPC');
  }
}

function command(root, action, component, input) {
  return { file: process.execPath, args: [worker, action, component], input: JSON.stringify(input),
    env: { ...systemSendEnvironment(), ZYLOS_DIR: root } };
}

export function sendComponentOwnerNotice(message, options) {
  return notifyConfiguredOwner(message, {
    readConfig: readZylosConfigOrThrow,
    reportUnknown: true,
    audience: 'user',
    sendAlert: (target, text) => sendOwnerAlert(target, text, options),
    log: () => console.error('Sandbox owner notice delivery attempt failed'),
  });
}

export function c4HostRoutes(root, { controlTarget = resolveControlTarget, requestUpgrade, notifyOwner } = {}) {
  const routes = new Map([
    ['/c4/receive', async ({ component, data, admit, deny }) => {
      requireArgs(data);
      const { parseReceiveArgs } = await import('../../../skills/comm-bridge/scripts/c4-receive.js');
      let input;
      try { input = parseReceiveArgs(data.args, { diagnostic: () => {} }); }
      catch { throw rpcError(400, 'INVALID_ARGS'); }
      // The sandbox client sends a --content-stdin body as content; the worker gets it as --content.
      const content = input.contentStdin ? data.content : input.content;
      if (typeof content !== 'string' || !content) throw rpcError(400, 'INVALID_ARGS');
      if ((input.channel && input.channel !== component) || input.coreSource) {
        deny('c4.receive', 'CROSS_CHANNEL_FORBIDDEN');
      }
      // A caller may omit its own channel in no-reply mode. Core still records its identity.
      await admit({ source: 'inbound', key: 'receive' }, 'c4.receive');
      const { endpoint, priority, noReply, requireIdle, json } = input;
      const rewritten = await rewriteInboundAttachments(content, root, component);
      const args = ['--channel', component, '--content', rewritten, '--priority', String(priority)];
      if (endpoint !== null) args.push('--endpoint', endpoint);
      if (noReply) args.push('--no-reply');
      if (requireIdle) args.push('--require-idle');
      if (json) args.push('--json');
      return command(root, 'receive', component, { args, endpoint });
    }],
    ['/c4/send', async ({ component, data, admit, deny }) => {
      requireArgs(data);
      let request;
      try { request = parseSendArgs(data.args, { isTTY: data.isTTY === true }); }
      catch { throw rpcError(400, 'INVALID_ARGS'); }
      if (request.kind !== 'external' || request.channel !== component) deny('c4.send', 'CROSS_CHANNEL_FORBIDDEN');
      const rawMessage = request.stdin ? data.content : request.message;
      const message = typeof rawMessage === 'string' ? rawMessage.trimEnd() : '';
      if (typeof message !== 'string' || !message) throw rpcError(400, 'EMPTY_CONTENT');
      await admit({ source: 'messaging', key: component }, 'c4.send');
      return command(root, 'send', component, { endpoint: request.endpoint, message });
    }],
    ['/c4/control', async ({ component, data, admit, deny }) => {
      if (data.action !== 'enqueue' || typeof data.content !== 'string' || !data.content.trim() ||
          data.content.trimStart().startsWith('[KEYSTROKE]') ||
          Object.keys(data).some(key => !CONTROL_KEYS.includes(key))) {
        deny('c4.control', 'CONTROL_ACTION_FORBIDDEN');
      }
      // The caller decides whether the agent acknowledges, as on the host; the deadline is bounded.
      // Either field may be omitted; a value that is given (including null) must be valid.
      if ((Object.hasOwn(data, 'noAckSuffix') && typeof data.noAckSuffix !== 'boolean') ||
          (Object.hasOwn(data, 'ackDeadline') && (!Number.isInteger(data.ackDeadline) ||
            data.ackDeadline < 1 || data.ackDeadline > MAX_CONTROL_ACK_DEADLINE))) {
        throw rpcError(400, 'INVALID_ARGS');
      }
      const { noAckSuffix = false, ackDeadline = null } = data;
      const target = await controlTarget(component, data.group);
      if (!target) deny('c4.control', 'CROSS_CHANNEL_FORBIDDEN');
      const rejection = target.hostedSource
        ? { target: target.hostedSource, reasonCode: 'CROSS_CHANNEL_FORBIDDEN', grantable: true } : undefined;
      await admit(controlGrant(target), 'c4.control', rejection);
      // The worker revalidates the original request before choosing the queue target.
      return command(root, 'control', component, { group: data.group, content: data.content, noAckSuffix, ackDeadline });
    }],
    // A component may look up only its own namespace and session group names, as on the host.
    ['/c4/db', async ({ component, data, admit, deny }) => {
      requireArgs(data);
      if (Object.keys(data).length !== 1) throw rpcError(400, 'INVALID_ARGS');
      let request;
      try { request = parseDbArgs(data.args); }
      catch { throw rpcError(400, 'INVALID_ARGS'); }
      if (request.component !== component) deny('c4.db', 'CROSS_CHANNEL_FORBIDDEN');
      await admit({ source: 'namespace', key: request.action ?? request.command }, 'c4.db');
      return command(root, 'db', component, { args: dbArgs(request) });
    }],
  ]);
  if (notifyOwner) {
    routes.set('/c4/owner-notice', async ({ component, data, admit }) => {
      const message = componentNotice(component, data.text);
      if (!message || Object.keys(data).length !== 1) {
        throw rpcError(400, 'INVALID_ARGS');
      }
      await admit({ source: 'ownerNotice', key: 'owner-notice' }, 'c4.owner-notice');
      return async ({ signal }) => {
        try {
          if (await notifyOwner(message, { signal, timeout: 15000 })) return;
        } catch (error) {
          if (error?.code !== OWNER_NOTICE_SEND_UNKNOWN) throw error;
          throw rpcError(502, OWNER_NOTICE_SEND_UNKNOWN);
        }
        throw rpcError(502, 'OWNER_NOTICE_SEND_FAILED');
      };
    });
  }
  if (requestUpgrade) {
    routes.set('/component/upgrade-request', async ({ component, data, admit }) => {
      if (Object.keys(data).length !== 0) throw rpcError(400, 'INVALID_ARGS');
      try {
        await admit({ source: 'autoUpgrade', key: 'upgrade' }, 'component.upgrade');
      } catch (error) {
        if (error.code === 'SANDBOX_PERMISSION_DENIED') throw rpcError(403, 'AUTO_UPGRADE_DISABLED');
        throw error;
      }
      return () => requestUpgrade(component, { automatic: true });
    });
  }
  return routes;
}
