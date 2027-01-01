#!/usr/bin/env node
import fs from 'node:fs';
import { isMainModule } from './is-main-module.js';
import * as database from './c4-db.js';
import { reserveStatusNotice, sendStatusNotice } from './status-notice.js';
import { messageForStatus } from './status-notice-templates.js';
import { validateChannel, validateEndpoint } from './c4-validate.js';
import { validateGroupName, composeSessionGroup, dataError, isDataError } from './c4-session-group.js';
import { appendEntryEvent } from './c4-entry-events.js';
import { queryRoute } from './c4-entry-route.js';
import { fixedAddressSessionGroup } from './c4-fixed-address.js';
import { loadCoreModule } from './router/core-modules.js';
const { readSessionMode } = await loadCoreModule('config.js');

// Accepted option names and value consumption live in the adjacent manifest so
// components can inspect the same argument list this receiver accepts.
export function readReceiveOptions(manifestUrl = new URL('./c4-receive-options.json', import.meta.url)) {
  const manifest = JSON.parse(fs.readFileSync(manifestUrl, 'utf8'));
  const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
  if (!isObject(manifest) || !isObject(manifest.options) ||
      Object.entries(manifest.options).some(([name, option]) =>
        !name.startsWith('--') || !isObject(option) || typeof option.takesValue !== 'boolean')) {
    throw new Error('Invalid c4-receive options manifest');
  }
  return manifest.options;
}

function loadReceiveOptions() {
  try { return readReceiveOptions(); }
  catch (error) { throw dataError('INTERNAL_ERROR', `failed to load c4-receive options: ${error.message}`, { persisted: [] }); }
}

export function parseReceiveArgs(args, { options = loadReceiveOptions(), diagnostic = console.error } = {}) {
  const result = { channel: null, endpoint: null, content: null, contentStdin: false, priority: 3,
    noReply: false, requireIdle: false, json: false };
  const values = { '--channel': 'channel', '--endpoint': 'endpoint', '--content': 'content',
    '--priority': 'priority', '--session-group': 'groupName', '--core-source': 'coreSource' };
  const flags = { '--no-reply': 'noReply', '--json': 'json', '--require-idle': 'requireIdle', '--block-queue-until-idle': 'requireIdle',
    '--content-stdin': 'contentStdin' };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!Object.hasOwn(options, arg)) {
      // Forward compatibility: a component may adopt a newer option before
      // this receiver knows it. Report only the name and keep the message.
      if (arg.startsWith('--')) {
        diagnostic(`Ignored unknown option: ${arg.split('=')[0]}`);
        if (i + 1 < args.length && !args[i + 1].startsWith('--')) i++;
        continue;
      }
      throw dataError('INVALID_ARGS', `Unexpected argument: ${arg}`);
    }
    if (options[arg].takesValue) {
      if (args[i + 1] === undefined) throw dataError('INVALID_ARGS', `Missing value for ${arg}`);
      const value = args[++i];
      if (values[arg]) result[values[arg]] = value;
    } else if (flags[arg]) result[flags[arg]] = true;
  }
  if (result.contentStdin && result.content !== null) throw dataError('INVALID_ARGS', '--content and --content-stdin cannot be combined');
  if (!result.content && !result.contentStdin) throw dataError('INVALID_ARGS', '--content is required');
  if (!result.channel && !result.noReply) throw dataError('INVALID_ARGS', '--channel is required unless --no-reply is set');
  if (!/^[123]$/.test(String(result.priority))) throw dataError('INVALID_ARGS', '--priority must be an integer 1, 2, or 3');
  result.priority = Number(result.priority);
  if (result.coreSource !== undefined && result.coreSource !== 'scheduler') throw dataError('INVALID_ARGS', 'Unknown --core-source');
  return result;
}

// The whole of stdin is the message body, kept exactly as received like
// --content. The stream decoder keeps multi-byte characters that span chunks intact.
async function readStdinContent() {
  if (process.stdin.isTTY) throw dataError('INVALID_ARGS', '--content-stdin requires the content to be piped on stdin');
  let content = '';
  process.stdin.setEncoding('utf8');
  try {
    for await (const chunk of process.stdin) content += chunk;
  } catch (error) {
    throw dataError('INTERNAL_ERROR', `failed to read content from stdin: ${error.message}`, { persisted: [] });
  }
  if (!content) throw dataError('INVALID_ARGS', '--content-stdin received no content');
  return content;
}

export async function receive(args, dependencies = {}, { launchConfig } = {}) {
  const db = dependencies.db ?? database;
  const routeQuery = dependencies.queryRoute ?? queryRoute;
  const append = dependencies.appendEntryEvent ?? appendEntryEvent;
  const reserve = dependencies.reserveStatusNotice ?? reserveStatusNotice;
  const send = dependencies.sendStatusNotice ?? sendStatusNotice;
  const diagnostic = dependencies.diagnostic ?? console.error;
  const receivedAt = (dependencies.now ?? Date.now)();
  const input = parseReceiveArgs(args, { diagnostic });
  if (input.contentStdin) input.content = await readStdinContent();
  const { channel: rawChannel, endpoint, content, noReply, priority, requireIdle, groupName, coreSource } = input;
  if (endpoint !== null) {
    try { validateEndpoint(endpoint); }
    catch (error) { throw dataError('INVALID_ARGS', `invalid endpoint: ${error.message}`); }
  }
  try {
    if (rawChannel) validateChannel(rawChannel, true);
    if (groupName !== undefined) validateGroupName(groupName);
  } catch (error) {
    const code = error.code?.startsWith('SESSION_GROUP_') ? error.code : 'INVALID_ARGS';
    await append({ event: 'group_rejected', conversation_id: null, channel: rawChannel || '', endpoint: endpoint || '',
      session_group: '', runtime: '', reason_code: code, detail: '' });
    throw dataError(code, code === 'INVALID_ARGS' ? `invalid channel or endpoint: ${error.message}` : error.message);
  }
  // A fixed address has exactly one session group; a caller-chosen group would give the same address two meanings.
  if (rawChannel && groupName !== undefined && fixedAddressSessionGroup(rawChannel, endpoint)) {
    await append({ event: 'group_rejected', conversation_id: null, channel: rawChannel, endpoint,
      session_group: '', runtime: '', reason_code: 'INVALID_ARGS', detail: '' });
    throw dataError('INVALID_ARGS', `--session-group is not accepted for the fixed address ${rawChannel} ${endpoint}`);
  }
  const configured = launchConfig !== undefined;
  if (configured) {
    if (rawChannel !== 'dashboard' || !endpoint || !groupName || noReply || coreSource ||
        endpoint !== groupName || !launchConfig || typeof launchConfig !== 'object' ||
        Array.isArray(launchConfig) || typeof launchConfig.runtime !== 'string' || !launchConfig.runtime.trim() ||
        Object.keys(launchConfig).some(key => !['runtime', 'model', 'effort', 'credential'].includes(key))) {
      throw dataError('INVALID_ARGS', 'Launch configuration requires a Dashboard draft first message');
    }
    const { assertNoUpgrade } = await loadCoreModule('upgrade-block.js');
    try { assertNoUpgrade(); }
    catch (cause) {
      if (!['UPGRADE_IN_PROGRESS', 'UPGRADE_STATE_UNREADABLE'].includes(cause.code)) throw cause;
      throw dataError('launch_target_unavailable', cause.message, { reason: cause.code, cause });
    }
    const { SUPPORTED_RUNTIMES } = await loadCoreModule('runtime/descriptors.js');
    const { runtimeExecutable } = await loadCoreModule('runtime/session-command.js');
    if (!SUPPORTED_RUNTIMES.includes(launchConfig.runtime)) {
      throw dataError('launch_config_invalid', 'Unsupported runtime', { reason: 'RUNTIME_UNSUPPORTED' });
    }
    try { (dependencies.runtimeExecutable ?? runtimeExecutable)(launchConfig.runtime); }
    catch (cause) {
      if (cause.code !== 'RUNTIME_NOT_INSTALLED') throw cause;
      throw dataError('launch_config_invalid', cause.message, { reason: cause.code, cause });
    }
    if (launchConfig.model !== undefined || launchConfig.effort !== undefined || launchConfig.credential !== undefined) await db.loadModelValidation();
  }
  const channel = rawChannel || 'system';
  const binding = rawChannel ? db.getChannelNamespace(rawChannel) : null;
  const preGroup = fixedAddressSessionGroup(channel, endpoint) ??
    (rawChannel ? (binding ? composeSessionGroup(binding.namespace, groupName) : null) : 'origin');
  let mode = {};
  try { mode = (dependencies.readSessionMode ?? readSessionMode)(); }
  catch { /* The route query handles unreadable configuration without losing inbound. */ }
  const nativeSingle = mode.mode === 'single' && mode.keyPresent;
  const hostedGroup = mode.mode === 'multi' && preGroup ? db.getSessionHost(preGroup) : null;
  const healthGroup = nativeSingle ? 'origin' : hostedGroup ?? preGroup;
  const request = { version: 2, type: 'route', requestId: `${process.pid}-${receivedAt}`, channel,
    endpoint, noReply, receivedAt, sessionGroup: healthGroup, componentName: rawChannel,
    ...(coreSource ? { coreSide: true, coreSource } : {}) };
  let route = configured ? null : await routeQuery(request);
  let record;
  try {
    record = db.insertConversation('in', channel, noReply ? null : endpoint, content, {
      status: 'pending', priority, requireIdle,
      ...(groupName !== undefined ? { groupName } : {}),
      ...(configured ? { launch: launchConfig } : {}) });
  } catch (error) {
    if (isDataError(error)) throw error;
    throw dataError('INTERNAL_ERROR', 'Inbound commit state is unknown; do not resend without checking.',
      { persisted: null, cause: error });
  }
  if (configured) {
    try { route = await routeQuery({ ...request, sessionGroup: record.session_group }); }
    catch (cause) {
      throw dataError('ROUTE_QUERY_FAILED', 'Inbound committed; health query failed. Do not resend.',
        { persisted: [record.id], id: record.id, cause });
    }
  }
  // Keep millisecond arrival evidence beside the committed row without changing
  // its second-resolution database timestamp or the routing decision.
  try {
    await append({ event: 'message_received', conversation_id: record.id,
      channel: record.channel, endpoint: record.endpoint_id || '', session_group: record.session_group,
      runtime: route.runtime, reason_code: 'pending', received_at_ms: receivedAt, detail: '' });
  } catch { /* Diagnostic failure must not change an already committed receive. */ }
  const result = { ok: true, action: 'queued',
    id: record.id, sessionGroup: record.session_group, runtime: route.runtime };
  if (noReply || coreSource || !endpoint || route.transitionHold || route.observation ||
      !['auth_failed', 'unavailable'].includes(route.health)) return result;
  const persisted = configured ? [record.id] : ['D1'];
  let claim;
  const finalRoute = { ...route, sessionGroup: nativeSingle ? 'origin' : record.session_group, noticeKind: 'queued' };
  try { claim = reserve(channel, endpoint, finalRoute); }
  catch {
    diagnostic(`status notice reservation failed after conversation ${record.id} committed`);
    throw dataError('UNHEALTHY_NOTIFY_FAILED', 'Inbound committed; status notice reservation failed. Do not resend.', { persisted, id: record.id });
  }
  if (claim.suppressed) return result;
  let sent;
  try { sent = await send(claim, messageForStatus({ context: 'queued' }), finalRoute); }
  catch (cause) {
    if (!configured) throw cause;
    throw dataError('UNHEALTHY_NOTIFY_UNCERTAIN', 'Inbound committed; status notice outcome unknown. Do not resend.',
      { persisted, id: record.id, cause });
  }
  if (sent.outcome === 'sent') return result;
  throw dataError(sent.outcome === 'failed' ? 'UNHEALTHY_NOTIFY_FAILED' : 'UNHEALTHY_NOTIFY_UNCERTAIN',
    `Inbound committed; status notice ${sent.outcome}. Do not resend.`, { persisted, id: record.id });
}

export async function main(args = process.argv.slice(2)) {
  const json = args.includes('--json');
  try {
    const result = await receive(args);
    console.log(json ? JSON.stringify(result) : `[C4] Message ${result.action === 'queued' ? 'queued' : 'handled'} (id=${result.id}, action=${result.action})`);
  } catch (error) {
    const contractError = isDataError(error);
    const code = contractError ? error.code : 'INTERNAL_ERROR';
    const persisted = contractError ? error.persisted ?? null : [];
    if (json) console.log(JSON.stringify({ ok: false, error: { code, message: error.message, persisted, ...(error.id ? { id: error.id } : {}) } }));
    else console.error(`Error [${code}]: ${error.message}`);
    process.exitCode = 1;
  } finally { database.close(); }
}
if (isMainModule(import.meta.url)) await main();
