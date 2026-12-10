import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { DASHBOARD_API_ACTIONS, SANDBOX_GROUP_CONTROL_ROUTE, STREAM_CARRIERS, validIdentifier } from '../../../public/js/wb/sandbox-profile.js';
import { sendJson } from '../http.js';

// The host-only channel sandbox-gateway uses to reach Dashboard for a sandboxed component. Only requests on this
// socket carry trusted context: the gateway replaces the component's own headers with X-Zylos-Sandbox-Source,
// -Channel and -Actions. The socket lives in the owner-only ~/zylos/sandbox directory, which is never mounted into a
// sandbox. The TCP listener removes these headers before anything reads them.

export const INTERNAL_SOCKET = 'dashboard-internal.sock';
const HEADER_PREFIX = 'x-zylos-sandbox-';
const ACTION = /^[a-z][a-zA-Z0-9]*(?:[._-][a-zA-Z0-9]+)*$/;
const KNOWN_ACTIONS = new Set(DASHBOARD_API_ACTIONS);

/** Drop every X-Zylos-Sandbox-* header from a request that did not arrive on the internal socket. */
export function stripSandboxHeaders(req) {
  if (req?.headers) {
    for (const name of Object.keys(req.headers)) {
      if (name.startsWith(HEADER_PREFIX)) delete req.headers[name];
    }
  }
  if (!Array.isArray(req?.rawHeaders)) return;
  for (let index = req.rawHeaders.length - 2; index >= 0; index -= 2) {
    if (String(req.rawHeaders[index]).toLowerCase().startsWith(HEADER_PREFIX)) req.rawHeaders.splice(index, 2);
  }
}

/**
 * The trusted context of an internal request, or null when it is missing or malformed. Actions are the granted
 * action names; a well-formed name this Dashboard does not know grants nothing. The channel, when present, must be
 * the source component's own name.
 */
export function sandboxContext(headers) {
  const source = headers['x-zylos-sandbox-source'];
  const actions = headers['x-zylos-sandbox-actions'];
  const channel = headers['x-zylos-sandbox-channel'];
  if (typeof source !== 'string' || !source.startsWith('component:')) return null;
  const component = source.slice('component:'.length);
  if (!validIdentifier(component)) return null;
  if (typeof actions !== 'string' || !actions) return null;
  const names = actions.split(',');
  if (names.some(name => !ACTION.test(name))) return null;
  if (channel !== undefined && (typeof channel !== 'string' || channel !== component)) return null;
  return { source, component, channel: channel ?? null, actions: new Set(names.filter(name => KNOWN_ACTIONS.has(name))) };
}

/** The grant that reads Origin's metrics view in single-session mode. */
export const ORIGIN_METRICS_ACTION = 'groups.counts';

/**
 * The only routes a sandboxed component can reach, each bound to the handler that serves it. A path matching no
 * row is refused, so API keys, the sandbox control plane, token exchange, conversations, group messages, component
 * lifecycle, Observer, Fleet and unlisted writes stay closed whatever a profile says. Order matters: fixed group paths
 * come before the group detail pattern. A `singleSession` row exists only while the instance is explicitly in
 * single-session mode; otherwise the request goes on to the next matching row, exactly as if the row were absent.
 */
export const SANDBOX_ROUTES = Object.freeze([
  { path: /^\/api\/health$/, action: 'instance.read', handler: 'health' },
  { path: /^\/api\/health\/ready$/, action: 'instance.read', handler: 'healthReady' },
  { path: /^\/api\/instance$/, action: 'instance.read', handler: 'instance' },
  { path: /^\/api\/instance\/resources$/, action: 'instance.read', handler: 'resources' },
  { path: /^\/api\/groups$/, action: 'groups.read', scoped: true, handler: 'groupList' },
  { path: /^\/api\/groups\/counts$/, action: 'groups.counts', handler: 'groupCounts' },
  { path: /^\/api\/groups\/activity$/, action: 'groups.read', scoped: true, handler: 'groupActivity' },
  { path: /^\/api\/groups\/origin$/, action: ORIGIN_METRICS_ACTION, singleSession: true, handler: 'originMetrics' },
  { path: /^\/api\/groups\/([^/]+)$/, action: 'groups.read', scoped: true, handler: 'group' },
  { path: /^\/api\/groups\/([^/]+)\/(runs|events|backlog|usage)$/, action: 'groups.read', scoped: true, handler: 'groupPart' },
  { method: 'POST', path: SANDBOX_GROUP_CONTROL_ROUTE, action: 'groups.control', scoped: true, handler: 'groupControl' },
  { path: /^\/api\/usage\/summary$/, action: 'usage.read', handler: 'usageSummary' },
  { path: /^\/api\/usage\/series$/, action: 'usage.read', handler: 'usageSeries' },
  { path: /^\/api\/schedules$/, action: 'schedules.read', scoped: true, handler: 'scheduleList' },
  { path: /^\/api\/schedules\/([^/]+)$/, action: 'schedules.read', scoped: true, handler: 'schedule' },
  { path: /^\/api\/schedules\/([^/]+)\/history$/, action: 'schedules.read', scoped: true, handler: 'scheduleHistory' },
  { path: /^\/api\/stream$/, action: 'stream.read', carriers: STREAM_CARRIERS, handler: 'stream' },
].map(route => Object.freeze(route)));

/**
 * The instance fields a sandboxed component may read: one projection shared by GET /api/instance and every
 * `instance` stream event. Accounts, supervisor and restart state, the running operation and anything else not
 * named here are left out, including fields added to the full payload later.
 */
export function sandboxInstanceView(payload) {
  const agent = payload?.agent ?? {};
  return {
    agent: { name: agent.name ?? null, color: agent.color ?? null, avatar_version: agent.avatar_version ?? null },
    tz: payload?.tz ?? null,
    session_mode: { sessionMode: payload?.session_mode?.sessionMode ?? null },
    default_runtime: payload?.default_runtime ?? null,
    defaults: payload?.defaults ?? null,
    versions: payload?.versions ?? null,
    runtimeHealth: payload?.runtimeHealth ?? null,
    resources: payload?.resources ?? null,
    services: payload?.services ?? null,
  };
}

/**
 * The Origin fields a component may read in single-session mode: one projection of the Origin group detail. There
 * Origin takes every channel's messages, so its display name, message preview, current action, running tools, queue
 * head, raw message start, configuration and run identity are left out, including fields added to the detail later.
 */
export function sandboxOriginMetricsView(detail) {
  const state = detail?.state ?? {};
  const info = detail?.runtimeInfo ?? {};
  const effective = detail?.effective ?? {};
  return {
    id: 'origin',
    presence: detail?.presence ?? null,
    side: detail?.side ?? null,
    state: {
      kind: state.kind ?? null, since: state.since ?? null,
      ...(state.stale ? { stale: true } : {}),
      ...(Object.hasOwn(state, 'sampledAt') ? { sampledAt: state.sampledAt } : {}),
      ...(Object.hasOwn(state, 'lastState') ? { lastState: state.lastState } : {}),
    },
    duration: detail?.duration ?? null,
    flags: detail?.flags ?? {},
    mainAgent: detail?.mainAgent ?? null,
    contextPct: detail?.contextPct ?? null,
    lastActivityAt: detail?.lastActivityAt ?? null,
    readAt: detail?.readAt ?? null,
    runtimeInfo: {
      runtime: info.runtime ?? null, model: info.model ?? null, effort: info.effort ?? null,
      runningVersion: info.runningVersion ?? null, installedVersion: info.installedVersion ?? null,
      update: info.update ?? null, pendingRestart: info.pendingRestart ?? null,
      ...(Object.hasOwn(info, 'modelMatches') ? { modelMatches: info.modelMatches } : {}),
    },
    effective: {
      runtime: effective.runtime ?? null, model: effective.model ?? null, effort: effective.effort ?? null,
      runtimeOverridden: effective.runtimeOverridden ?? null, modelOverridden: effective.modelOverridden ?? null,
    },
  };
}

export function refuse(res, code, message = 'The sandbox grant does not cover this request') {
  sendJson(res, 403, { ok: false, error: { code, message } });
}

/** Which stream events a context receives: `instance` with instance.read, `groups` with groups.counts. */
export function streamEvents(context) {
  return {
    instance: context.actions.has('instance.read'),
    groups: context.actions.has('groups.counts'),
  };
}

/**
 * The request handler of the internal socket. `handlers` supplies one function per SANDBOX_ROUTES handler name;
 * each receives `{req,res,url,params,context}` only after its own route's grant was checked. `singleSession()`
 * says whether the instance is explicitly in single-session mode; it is read only for a request a `singleSession`
 * row matches, and anything but `true` (including a failure) keeps that row out.
 */
export function createSandboxInternalHandler(handlers, { singleSession = async () => false } = {}) {
  const routes = SANDBOX_ROUTES.map(route => {
    const run = handlers[route.handler];
    if (typeof run !== 'function') throw new Error(`Missing sandbox route handler: ${route.handler}`);
    return { ...route, run };
  });
  return async (req, res) => {
    delete req.headers.authorization;
    delete req.headers.cookie;
    let url;
    try { url = new URL(req.url, 'http://localhost'); } catch { url = null; }
    res.apiPath = url?.pathname ?? '-';
    res.apiWrite = false;
    const context = sandboxContext(req.headers);
    if (!context) { refuse(res, 'SANDBOX_CONTEXT_INVALID', 'The request carries no valid sandbox context'); return; }
    if (!url) { refuse(res, 'API_NOT_REGISTERED'); return; }
    let params = null, route = null, single;
    for (const entry of routes) {
      if (req.method !== (entry.method ?? 'GET') || !(params = entry.path.exec(url.pathname))) continue;
      if (entry.singleSession) {
        if (single === undefined) single = await Promise.resolve().then(singleSession).then(value => value === true, () => false);
        if (!single) continue;
      }
      route = entry;
      break;
    }
    if (!route) { refuse(res, 'API_NOT_REGISTERED'); return; }
    res.apiWrite = route.method === 'POST';
    if (!context.actions.has(route.action)) { refuse(res, 'API_NOT_ALLOWED'); return; }
    if (route.scoped && context.channel === null) { refuse(res, 'SANDBOX_CHANNEL_REQUIRED', 'This request needs a channel scope'); return; }
    if (route.carriers) {
      const events = streamEvents(context);
      if (!events.instance && !events.groups) { refuse(res, 'API_NOT_ALLOWED'); return; }
    }
    await route.run({ req, res, url, params: params.slice(1), context });
  };
}

function ownerOnlyDirectory(directory) {
  try { fs.mkdirSync(directory, { mode: 0o700 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0) {
    throw Object.assign(new Error('The sandbox directory is not owner-only'), { code: 'unsafe_directory' });
  }
}

// A leftover socket from a previous Dashboard is replaced; a live one, or anything that is not this user's socket, is not.
async function clearStaleSocket(file) {
  let stat;
  try { stat = fs.lstatSync(file); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  if (!stat.isSocket() || stat.uid !== process.getuid()) {
    throw Object.assign(new Error('The internal socket path is not a socket of this user'), { code: 'unsafe_socket' });
  }
  await new Promise((resolve, reject) => {
    const probe = net.createConnection(file);
    probe.setTimeout(500, () => probe.destroy(Object.assign(new Error('Socket probe timed out'), { code: 'socket_busy' })));
    probe.once('connect', () => {
      probe.destroy();
      reject(Object.assign(new Error('The internal socket is already in use'), { code: 'socket_busy' }));
    });
    probe.once('error', error => error.code === 'ECONNREFUSED' ? resolve() : reject(error));
  });
  fs.unlinkSync(file);
}

/**
 * Listen on ~/zylos/sandbox/dashboard-internal.sock (directory 0700, socket 0600). Only `handler` serves it; the
 * server has no upgrade path. Resolves to the server once it accepts connections.
 */
export async function listenSandboxInternal(zylosDir, handler) {
  const directory = path.join(zylosDir, 'sandbox');
  const file = path.join(directory, INTERNAL_SOCKET);
  if (Buffer.byteLength(file) > 107) throw Object.assign(new Error('The internal socket path is too long'), { code: 'socket_path_too_long' });
  ownerOnlyDirectory(directory);
  await clearStaleSocket(file);
  const server = http.createServer({ maxHeaderSize: 8192, headersTimeout: 5000, requestTimeout: 0 }, (req, res) => {
    Promise.resolve().then(() => handler(req, res)).catch(() => {
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: { code: 'internal_error', message: 'Request failed' } });
      else if (!res.writableEnded) res.end();
    });
  });
  server.on('upgrade', (_req, socket) => socket.destroy());
  server.on('clientError', (_error, socket) => socket.destroy());
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(file, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  try { fs.chmodSync(file, 0o600); }
  catch (error) {
    server.close();
    throw error;
  }
  return server;
}
