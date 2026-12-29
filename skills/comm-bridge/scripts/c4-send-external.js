import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { loadCoreModule } from './router/core-modules.js';
import { resolveCoreConfigModule } from './core-config-loader.js';
import { sendError } from './c4-send-args.js';
import { replyEndpoint } from './dashboard-endpoint.js';
import { safeEntryId } from './c4-entry-id.js';
import { queryComponentSessionGroup, fixedAddressSessionGroup } from './c4-component-session-group.js';
import { assertOutboundSession, isNativeSingle, originReplyAllowed, readConfiguredSessionMode } from './c4-outbound-session.js';
import { readChannelHookMetadata, runBeforeSendHook } from './c4-channel-hooks.js';
import { composeSessionGroup } from './c4-session-group.js';
import { prepareOutboundMedia } from './c4-outbound-media.js';
import { CONTENT_PREFIX, describeC4ContentRejection, parseC4Content } from './c4-content-schema.js';

/** Dashboard has its own registered attachment envelope; plain MEDIA text stays text there. */
export function parsesOutboundMedia(channel) {
  return channel !== 'dashboard';
}

const pathsModule = path.join(path.dirname(resolveCoreConfigModule()), 'session-group-paths.js');
const { runDirFromEnv, legacyRunDir } = await import(pathToFileURL(pathsModule).href);

const { assertTransactionAdmission, UPGRADE_BLOCKED_EXIT, UPGRADE_IN_PROGRESS } = await loadCoreModule('sandbox/admission.js');
const { componentServiceCommand, componentSandboxSelected } = await loadCoreModule('sandbox/component-command.js');
const { EXEC_UNAVAILABLE } = await loadCoreModule('sandbox/service-exec.js');
const { readChannelCapabilities } = await loadCoreModule('component-hook-declarations.js');

const upgradeBlocked = () => sendError(UPGRADE_IN_PROGRESS, 'Component upgrade in progress. Message not sent (UPGRADE_IN_PROGRESS)');

export const ARG_PAYLOAD_MAX = 131071;

export function senderSessionId(env = process.env) {
  try {
    const filename = env.ZYLOS_RUN_ID
      ? path.join(runDirFromEnv(env).dir, 'current-session.json')
      : path.join(legacyRunDir(env), 'foreground-session.json');
    const identity = JSON.parse(fs.readFileSync(filename, 'utf8'));
    if (env.ZYLOS_RUN_ID && identity.runId !== env.ZYLOS_RUN_ID) return null;
    const sessionId = env.ZYLOS_RUN_ID ? identity.sessionId : identity.session_id;
    return typeof sessionId === 'string' && sessionId ? sessionId : null;
  } catch { return null; }
}

export function readAbsorbedReply(runId, id, api) {
  const exactId = safeEntryId(id);
  if (exactId === null) throw sendError('ABSORBED_NOT_IN_RUN', 'Conversation is not absorbed in this run');
  return api.getDb().transaction(() => {
    const run = api.getModeTransition({ runId });
    if (!run) throw sendError('RUN_NOT_FOUND', 'Mode transition does not exist');
    if (!run.absorbed_ids.includes(exactId)) throw sendError('ABSORBED_NOT_IN_RUN', 'Conversation is not absorbed in this run');
    const [record] = api.getConversationsByRange(exactId, exactId);
    if (!record || record.status !== 'switch_absorbed') throw sendError('ABSORBED_MISMATCH', 'Absorbed conversation is missing or has changed state');
    return { kind: 'external', channel: record.channel, endpoint: replyEndpoint(record),
      id: exactId, runId };
  })();
}

export function assertEndpointPassable(endpoint, id) {
  if (endpoint === null) return;
  if (typeof endpoint !== 'string' || !endpoint) throw sendError('INVALID_ARGS', 'Invalid endpoint');
  if (endpoint.includes('\0') || Buffer.byteLength(endpoint) > ARG_PAYLOAD_MAX) {
    throw sendError('ENDPOINT_NOT_PASSABLE', `Endpoint cannot be passed as an argv value${id === undefined ? '' : ` (id: ${id})`}`);
  }
}

/**
 * Check everything about an outbound address before any hook runs or anything
 * is recorded: channel, admission, sender script, endpoint and which session
 * owns the address. The returned target runs the BeforeSend hook and delivers.
 */
export async function openExternalSend(request, { api, skillsDir, env = process.env,
  readSessionMode = readConfiguredSessionMode, runHook } = {}) {
  const { channel, endpoint } = request;
  if (typeof channel !== 'string' || !channel || channel.includes('..') || /[/\\\0]/.test(channel)) {
    throw sendError('INVALID_ARGS', 'Invalid channel');
  }
  const root = path.resolve(skillsDir, '../..');
  const checkAdmission = () => {
    try { assertTransactionAdmission(root, channel); }
    catch (error) { if (error.code === UPGRADE_IN_PROGRESS) throw upgradeBlocked(); throw error; }
  };
  checkAdmission();
  const script = path.join(skillsDir, channel, 'scripts', 'send.js');
  try {
    if (!fs.statSync(script, { throwIfNoEntry: false })?.isFile()) throw new Error('Channel script not found');
  } catch {
    throw sendError('INVALID_ARGS', 'Invalid channel: Channel script not found or component unavailable');
  }
  assertEndpointPassable(endpoint, request.id);
  const hasSender = Object.hasOwn(env, 'ZYLOS_SESSION_GROUP');
  const senderGroup = env.ZYLOS_SESSION_GROUP;
  if (hasSender && (typeof senderGroup !== 'string' || !senderGroup ||
      (senderGroup !== 'origin' && !api.getDb().prepare('SELECT 1 FROM group_heads WHERE session_group=?').get(senderGroup)))) {
    throw sendError('UNKNOWN_GROUP', 'Unknown sender session group');
  }
  const fixed = fixedAddressSessionGroup(channel, endpoint);
  let groupName = fixed || undefined;
  if (!fixed) {
    try {
      groupName = queryComponentSessionGroup({ component: channel, endpoint }, { skillsDir, env }).groupName ?? undefined;
    } catch (error) {
      if (error.code === UPGRADE_IN_PROGRESS) throw upgradeBlocked();
      if (error.code !== 'SESSION_GROUP_QUERY_FAILED') throw error;
      throw Object.assign(sendError(error.code,
        `${error.message}. Nothing was sent or recorded. This is a component bug or an environment problem: tell your user the message was not sent and report the error. Do not retry through another thread.`),
      { reason: error.reason, stderr: error.stderr });
    }
  }
  const route = { groupName, wholeGroup: groupName === undefined };
  // Native single: Origin handles every address, so nothing is checked and
  // every outbound row is recorded under origin; the answer only feeds the hook.
  const single = (!hasSender || senderGroup === 'origin') && await isNativeSingle(readSessionMode);
  let recordGroup;
  if (single) recordGroup = 'origin';
  else if (hasSender) {
    const ownerGroup = fixed || api.resolveSessionGroup('out', channel, endpoint, route);
    if (senderGroup === 'origin' && ownerGroup !== 'origin' && originReplyAllowed(api, channel, endpoint)) recordGroup = 'origin';
    else {
      const host = senderGroup === ownerGroup ? null : api.getSessionHost(ownerGroup);
      assertOutboundSession(senderGroup, ownerGroup, request, host);
      if (host === senderGroup) recordGroup = senderGroup;
    }
  }
  checkAdmission();
  const stdinDelivery = readChannelHookMetadata(channel, { skillsDir })?.delivery === 'stdin';
  const bundledDashboard = channel === 'dashboard';
  const hookGroup = senderGroup ?? (single ? 'origin' : fixed || composeSessionGroup(channel, groupName));
  /** Run the BeforeSend hook on one message and return the content to send. */
  const applyHook = async content => {
    let hook;
    try {
      hook = await runBeforeSendHook({ ...request, ...route }, content, {
        skillsDir, env, group: hookGroup, bundledDashboard, run: runHook,
      });
    } catch (error) {
      if (error.code === UPGRADE_IN_PROGRESS) throw upgradeBlocked();
      throw error;
    }
    checkAdmission();
    return hook?.content ?? content;
  };
  return { request, channel, endpoint, root, script, route, recordGroup, stdinDelivery, checkAdmission, applyHook };
}

/** Project a marked outbound message for a channel that accepts readable text. */
function convertForChannel(content, tier) {
  const parsed = parseC4Content(content, { submission: true });
  if (parsed.kind === 'invalid') {
    if (parsed.fallbackText) return parsed.fallbackText;
    throw sendError('STRUCTURED_CONTENT_INVALID',
      describeC4ContentRejection(content) + ' Nothing was sent or recorded.');
  }
  const envelope = parsed.envelope;
  let body = envelope.fallbackText;
  if (tier === 'markdown' && envelope.kind === 'message' && !envelope.interrupt) {
    body = envelope.blocks
      .map(block => block.type === 'markdown' ? block.data.text : block.fallbackText)
      .filter(text => typeof text === 'string' && text.trim())
      .join('\n\n') || body;
  }
  return body + parsed.suffix;
}

/**
 * `stageMedia` is set only by the host `c4-send.js` entry: it checks a
 * first-line `[MEDIA:]` attachment and copies it into a sandboxed target's
 * data directory. Other callers, including the sandbox gateway, pass the
 * delivery content through without attachment preparation. All callers apply
 * the channel's structured content capability.
 */
export async function sendExternal(request, message, { api, skillsDir, env = process.env,
  readSessionMode = readConfiguredSessionMode, runHook, spawnSender = spawn, stageMedia = false,
  mediaTmpRoot, onConverted } = {}) {
  const target = await openExternalSend(request, { api, skillsDir, env, readSessionMode, runHook });
  const { root, channel, checkAdmission } = target;
  message = await target.applyHook(message);
  let delivered = message;
  let convertedTier;
  if (message.startsWith(CONTENT_PREFIX)) {
    const { content: tier } = readChannelCapabilities(channel, skillsDir);
    if (tier !== 'envelope') {
      delivered = convertForChannel(message, tier ?? 'text');
      convertedTier = tier;
    }
  }
  if (stageMedia && parsesOutboundMedia(channel)) {
    delivered = await prepareOutboundMedia(delivered, {
      root, component: channel, stage: componentSandboxSelected(root, channel), tmpRoot: mediaTmpRoot,
    });
    checkAdmission();
  }
  const record = await deliverExternal(target, message, delivered, { api, env, spawnSender });
  if (convertedTier !== undefined) onConverted?.(channel, convertedTier);
  return record;
}

/**
 * Record one outbound message and run the component sender. `recorded` is the
 * audit text; `delivered` is what the sender receives, with `attachments` in
 * the stdin packet when the component declared it takes them.
 */
export function deliverExternal(target, recorded, delivered, { api, env = process.env, spawnSender = spawn, attachments } = {}) {
  const { channel, endpoint, root, script, route, recordGroup, stdinDelivery } = target;
  const record = api.insertConversation('out', channel, endpoint, recorded,
    { status: 'delivered', ...route, ...(recordGroup ? { recordGroup } : {}), sessionId: senderSessionId(env),
      ...(env.ZYLOS_SYSTEM_SEND === '1' ? { deliveryAction: 'system_notice' } : {}) });
  return new Promise((resolve, reject) => {
    let child;
    let inputError;
    let settled = false;
    const fail = (action, error) => {
      if (settled) return;
      settled = true;
      try {
        api.getDb().prepare("UPDATE conversations SET status='failed',delivery_action=CASE WHEN delivery_action='system_notice' THEN delivery_action ELSE ? END WHERE id=? AND direction='out'")
          .run(action, record.id);
      } catch (cause) {
        error.cause = cause;
      }
      reject(error);
    };
    const spawnFailed = error => fail('spawn_failed', sendError('COMPONENT_SPAWN_FAILED',
      `Component did not start (${error.code || 'UNKNOWN'}); audit retained; not sent`));
    const args = stdinDelivery ? [script] : [script, ...(endpoint === null ? [] : [endpoint]), delivered];
    let sandbox;
    try {
      sandbox = componentServiceCommand(root, channel, path.dirname(path.dirname(script)), script, args.slice(1));
      child = spawnSender(process.execPath, sandbox?.args ?? args, {
        detached: !!sandbox, env, stdio: stdinDelivery ? ['pipe', 'inherit', 'inherit'] : 'inherit',
      });
    }
    catch (error) {
      if (error.code === UPGRADE_IN_PROGRESS) fail('spawn_failed', upgradeBlocked());
      else spawnFailed(error);
      return;
    }
    const signals = ['SIGTERM', 'SIGINT', 'SIGHUP'];
    const stop = () => child.kill('SIGKILL');
    const forward = () => child.kill('SIGTERM');
    const cleanup = () => {
      process.off('exit', stop);
      for (const signal of signals) process.off(signal, forward);
    };
    process.on('exit', stop);
    for (const signal of signals) process.on(signal, forward);
    child.once('error', error => {
      cleanup();
      spawnFailed(error);
    });
    child.once('close', (code, signal) => {
      cleanup();
      if (settled) return;
      if (sandbox && code === UPGRADE_BLOCKED_EXIT) { fail('spawn_failed', upgradeBlocked()); return; }
      if (sandbox && code === EXEC_UNAVAILABLE) { spawnFailed({ code: EXEC_UNAVAILABLE }); return; }
      if (sandbox && signal === 'SIGKILL') {
        fail('send_failed', Object.assign(sendError('SEND_FAILED',
          'Delivery unconfirmed. The component sender was interrupted.'), { exitCode: 1 }));
        return;
      }
      if (code === 0 && !inputError) { settled = true; resolve(record); }
      else fail('send_failed', Object.assign(sendError('SEND_FAILED', `Failed to send: ${inputError ? 'component stdin failed' : `component exit ${code ?? signal}`}; audit retained; delivery unconfirmed`), { exitCode: inputError && code === 0 ? 1 : code }));
    });
    if (stdinDelivery) {
      child.stdin.on('error', error => { inputError = error; });
      child.stdin.end(JSON.stringify({ version: 1, c4_id: record.id, channel: record.channel,
        endpoint_id: record.endpoint_id, session_group: record.session_group, content: delivered,
        ...(attachments ? { attachments } : {}) }));
    }
  });
}

export function recordVoid(request, message, { api, env = process.env } = {}) {
  if (!request.endpoint) throw sendError('INVALID_ARGS', 'Endpoint is required for the void channel');
  const group = Object.hasOwn(env, 'ZYLOS_SESSION_GROUP') ? env.ZYLOS_SESSION_GROUP : env.ZYLOS_RUN_ID ? 'origin' : null;
  if (group === '') throw sendError('UNKNOWN_GROUP', 'Unknown recording group');
  return api.insertConversation('out', 'void', request.endpoint, message,
    { status: 'delivered', handoffGroup: group, sessionId: senderSessionId(env) });
}
