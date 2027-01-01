import { loadCoreModule } from '../core-modules.js';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { DASHBOARD_API_ACTIONS, dashboardApiAction, validIdentifier } from '../../../public/js/wb/sandbox-profile.js';
import { componentRoute, ROUTE_PERMISSIONS, SANDBOX_ORIGIN_METRICS, STREAM_EVENT_PERMISSIONS } from '../../../public/js/wb/dashboard-routes.js';
import { logInternalError, sendJson } from '../http.js';
import { canonicalGrants } from '../../../public/js/wb/sandbox-profile.js';
import { fullComponentGrant, isSttStreamUpgrade, unrestrictedActions } from '../../../public/js/wb/dashboard-routes.js';
import { attachComponent } from '../component-context.js';
import { checkGatewayPeer, checkHostPeer } from '../host-peer.js';
import { auditAccess } from '../host-audit.js';

// The host-only channel sandbox-gateway uses to reach Dashboard for a sandboxed component. Only requests on this
// socket carry trusted context: the gateway replaces the component's own headers with X-Zylos-Sandbox-Source,
// -Channel and -Actions. The socket lives in the owner-only ~/zylos/sandbox directory, which is never mounted into a
// sandbox. The TCP listener removes these headers before anything reads them.
//
// Host components (not sandboxed) use a second socket, ~/zylos/sock/dashboard.sock: the same routes and handlers,
// with the caller naming itself in X-Zylos-Component and Core supplying its grants. Any X-Zylos-Sandbox-* header a
// caller sends there is dropped. Core never mounts ~/zylos/sock into a sandbox.

export const INTERNAL_SOCKET = 'dashboard-internal.sock';
/** The host component entry, at the same name a sandboxed component finds in its /zylos/sock. */
export const HOST_SOCKET = 'dashboard.sock';
const COMPONENT_HEADER = 'x-zylos-component';
const HEADER_PREFIX = 'x-zylos-sandbox-';
const ACTION = /^[a-z][a-zA-Z0-9]*(?:[._-][a-zA-Z0-9]+)*$/;
const KNOWN_ACTIONS = new Set(DASHBOARD_API_ACTIONS);
const hostAcceptedAt = new WeakMap();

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
  if (typeof actions !== 'string' || (!actions && !headers['x-zylos-sandbox-grants'])) return null;
  const names = actions ? actions.split(',') : [];
  if (names.some(name => !ACTION.test(name))) return null;
  if (channel !== undefined && (typeof channel !== 'string' || channel !== component)) return null;
  return { source, component, channel: channel ?? null, actions: new Set(names.filter(name => KNOWN_ACTIONS.has(name))) };
}

/** Component handlers required by the shared routing table. */
export const SANDBOX_ROUTES = Object.freeze([
  ...ROUTE_PERMISSIONS.flatMap(([, , , handler]) => handler ? [Object.freeze({ handler })] : []),
  Object.freeze({ handler: 'originMetrics' }),
]);

/**
 * The instance fields a sandboxed component may read: one projection shared by GET /api/instance and every
 * `instance` stream event. Accounts, supervisor and restart state, the running operation and anything else not
 * named here are left out, including fields added to the full payload later.
 */
export function sandboxInstanceView(payload, accounts = false) {
  const agent = payload?.agent ?? {};
  const address = payload?.public_address;
  return {
    agent: { name: agent.name ?? null, color: agent.color ?? null, avatar_version: agent.avatar_version ?? null },
    tz: payload?.tz ?? null,
    public_address: {
      public_url: address?.public_url ?? null,
      listen: { domain: address?.listen?.domain ?? null, protocol: address?.listen?.protocol ?? null, port: address?.listen?.port ?? null },
    },
    session_mode: { sessionMode: payload?.session_mode?.sessionMode ?? null },
    default_runtime: payload?.default_runtime ?? null,
    defaults: payload?.defaults ?? null,
    versions: payload?.versions ?? null,
    runtimeHealth: payload?.runtimeHealth ?? null,
    resources: payload?.resources ?? null,
    services: payload?.services ?? null,
    ...(accounts && { accounts: payload?.accounts }),
  };
}

/**
 * Every place a group row or detail carries engine credential metadata. A component reads groups through
 * sandboxGroupView, which removes these paths; a change that adds a credential field to a group adds its path here.
 */
export const CREDENTIAL_PATHS = Object.freeze([
  ['config', 'credential'], ['config', 'credentialError'], ['launchConfig', 'credential'], ['target', 'credential'],
  ['live', 'credential'], ['desired', 'credential'], ['desired', 'credentialName'], ['desired', 'credentialSource'], ['wait', 'credential'],
  ['wait', 'credentialName'], ['flags', 'blocked', 'credential'], ['flags', 'blocked', 'credentialName'],
].map(Object.freeze));

/**
 * A group detail or list item as a component reads it: a copy without the credential paths, so the shared snapshot
 * row and the Dashboard's own views keep them. Every other field stays as the Dashboard returns it.
 */
export function sandboxGroupView(row) {
  if (!row || typeof row !== 'object') return row;
  const view = structuredClone(row);
  for (const path of CREDENTIAL_PATHS) {
    const parent = path.slice(0, -1).reduce((node, key) => node && typeof node === 'object' ? node[key] : undefined, view);
    if (parent && typeof parent === 'object') delete parent[path.at(-1)];
  }
  return view;
}

/**
 * The Origin fields a component may read in single-session mode: one projection of the Origin group detail. There
 * Origin takes every channel's messages, so its display name, message preview, current action, running tools, queue,
 * flags (queued counts and times aggregate every channel), last activity time, raw message start, configuration and
 * run identity are left out, including fields added to the detail later.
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
    mainAgent: detail?.mainAgent ?? null,
    contextPct: detail?.contextPct ?? null,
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

/** Which stream events a component receives under the permissions it holds. */
export function streamEvents(context) {
  return Object.fromEntries(Object.entries(STREAM_EVENT_PERMISSIONS)
    .map(([event, permission]) => [event, context.actions.has(permission)]));
}

function routeTable(handlers) {
  return new Map(SANDBOX_ROUTES.map(route => {
    const run = handlers[route.handler];
    if (typeof run !== 'function') throw new Error(`Missing sandbox route handler: ${route.handler}`);
    return [route.handler, run];
  }));
}

function stripCredentials(req) {
  delete req.headers.authorization;
  delete req.headers.cookie;
}

// Credentials never reach a route handler on either socket. Returns the parsed URL, or null when it cannot be parsed.
function prepare(req, res) {
  stripCredentials(req);
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch { url = null; }
  res.apiPath = url?.pathname ?? '-';
  res.apiWrite = false;
  return url;
}

async function singleSessionFor(req, url, singleSession) {
  if (req.method !== 'GET' || url?.pathname !== SANDBOX_ORIGIN_METRICS.path) return false;
  return Promise.resolve().then(singleSession).then(value => value === true, () => false);
}

// Awaits nothing before admitted: a caller that checked something just before can rely on it still holding there.
async function dispatch(routes, req, res, url, context, { single, admitted = () => {} }) {
  const route = url && componentRoute(req.method, url.pathname, { single });
  if (!route) { refuse(res, 'API_NOT_REGISTERED'); return; }
  const { permission, handler, params } = route;
  res.apiWrite = req.method === 'POST';
  if (![permission].flat().some(name => context.actions.has(name))) { refuse(res, 'API_NOT_ALLOWED'); return; }
  if (dashboardApiAction(permission)?.scoped && context.channel === null) {
    refuse(res, 'SANDBOX_CHANNEL_REQUIRED', 'This request needs a channel scope'); return;
  }
  admitted(route);
  await routes.get(handler)({ req, res, url, params, context });
}

/**
 * The request handler of the internal socket. `handlers` supplies one function per SANDBOX_ROUTES handler name;
 * each receives `{req,res,url,params,context}` only after its own route's grant was checked. `singleSession()`
 * says whether the instance is explicitly in single-session mode. It is read only for the literal Origin metrics
 * path, and only `true` enables the metrics view.
 */
function routeFull(req, res, identity, grant, { main, root, track, sandbox = false }, peer) {
  const { name, read } = identity;
  auditAccess(root, req, res, { component: name, sandbox, permission: grant.action, ...peer });
  if (peer && !peer.peerMatches) return refuse(res, 'COMPONENT_PEER_MISMATCH', peer.reason);
  let current;
  try { current = read(); } catch { return refuse(res, 'API_NOT_ALLOWED'); }
  if (!main || !fullComponentGrant(req.method, req.url, current)) return refuse(res, 'API_NOT_ALLOWED');
  attachComponent(req, name, current, read);
  track?.({ component: name, res, full: unrestrictedActions(current), ...(sandbox && { read }) });
  return main(req, res);
}

function narrowGrants(saved, forwarded, name) {
  return canonicalGrants(saved).flatMap(grant => {
    const sent = forwarded.get(grant.action);
    if (!sent) return [];
    if (!grant.scope) return sent.scope ? [] : [grant];
    const savedChannel = grant.scope.channel;
    const sentChannel = sent.scope?.channel;
    if (![name, '*'].includes(savedChannel) || ![name, '*'].includes(sentChannel)) return [];
    return [sentChannel === name ? { ...grant, scope: { channel: name } } : grant];
  });
}

export function createSandboxInternalHandler(handlers, { singleSession = async () => false, main, root,
  readGrants, track, checkPeer = checkGatewayPeer, sttStream } = {}) {
  const routes = routeTable(handlers);
  const handler = async (req, res) => {
    const url = prepare(req, res);
    const encoded = req.headers['x-zylos-sandbox-grants'];
    const context = sandboxContext(req.headers);
    if (!context) { refuse(res, 'SANDBOX_CONTEXT_INVALID', 'The request carries no valid sandbox context'); return; }
    if (encoded) {
      const name = context.component;
      let forwarded;
      try {
        const grants = JSON.parse(Buffer.from(encoded, 'base64').toString());
        if (!Array.isArray(grants)) throw new Error('Invalid forwarded grants');
        forwarded = new Map(canonicalGrants(grants).map(grant => [grant.action, grant]));
      }
      catch { return refuse(res, 'SANDBOX_CONTEXT_INVALID'); }
      const read = () => narrowGrants(readGrants(name), forwarded, name);
      let dashboardApi;
      try { dashboardApi = read(); }
      catch { return refuse(res, 'API_NOT_ALLOWED'); }
      if (req.method === 'GET' && url?.pathname === '/api/host/grants') return sendJson(res, 200, { component: name, dashboardApi });
      const grant = fullComponentGrant(req.method, req.url, dashboardApi);
      if (grant) {
        const peer = await checkPeer(req.socket);
        return routeFull(req, res, { name, read }, grant, { main, root, track, sandbox: true }, peer);
      }
      const allowed = new Set(dashboardApi.map(g => g.action));
      context.actions = new Set([...context.actions].filter(action => allowed.has(action)));
    }
    await dispatch(routes, req, res, url, context, { single: await singleSessionFor(req, url, singleSession) });
  };
  if (sttStream) handler.upgrade = (req, socket, head) => {
    if (!isSttStreamUpgrade(req)) return socket.destroy();
    const context = sandboxContext(req.headers);
    if (!context) return socket.destroy();
    stripCredentials(req);
    sttStream.upgrade(req, socket, head, { principalId: context.source });
  };
  return handler;
}

// Refusals the host entry passes on as they are; any other failure while looking up the caller also refuses.
const MAX_GRANT_READS = 3;
const HOST_REFUSALS = new Set(['COMPONENT_IDENTITY_INVALID', 'INVALID_SANDBOX_PROFILE', 'API_NOT_REGISTERED',
  'CROSS_CHANNEL_FORBIDDEN']);

/** The granted action names a host component's dashboardApi gives it, scoped grants only for its own channel. */
export function hostContext(name, dashboardApi) {
  const actions = dashboardApi.filter(grant => !grant.scope || grant.scope.channel === name).map(grant => grant.action);
  return { source: 'component:' + name, component: name, channel: name,
    actions: new Set(actions.filter(action => KNOWN_ACTIONS.has(action))) };
}

/**
 * The request handler of the host component socket: the same routes and handlers as the internal socket, with the
 * caller named by X-Zylos-Component instead of trusted gateway headers. `resolve(value)` returns `null` for no
 * identity or `{ name, dashboardApi, stale }`, and throws a coded error for an invalid identity or profile;
 * `stale()` turns true once the component's grants may have changed since they were read. `admit(req, name, { single })`
 * applies the checks the sandbox gateway makes before it forwards a request (route shape, `channel` queries and group
 * ownership) and returns a refusal code or null; `single` is this request's one reading of `singleSession()`. `track({ component, res, action, events })` is told about each
 * request that passed every check, so a later grant change can close it (see hostGrantsLost).
 */
export function createHostComponentHandler(handlers, { resolve, admit, track = () => {}, log = () => {},
  singleSession = async () => false, main, root, checkPeer = checkHostPeer, sttStream }) {
  const routes = routeTable(handlers);
  const handler = async (req, res) => {
    const value = req.headers[COMPONENT_HEADER];
    stripSandboxHeaders(req);
    const url = prepare(req, res);
    if (value === undefined || value === '') {
      refuse(res, 'COMPONENT_IDENTITY_REQUIRED', 'The request does not name its component');
      return;
    }
    // Read once, before admission: the gateway pre-checks and the route table see the same answer, and nothing is
    // awaited between the staleness check and `track` below.
    const single = await singleSessionFor(req, url, singleSession);
    let context;
    try {
      // Grants that changed while this request was being admitted are read again, so the route runs and is tracked
      // under grants no later than the last revalidation. Only a profile saved again and again keeps them changing.
      for (let reads = 1; ; reads++) {
        const identity = await resolve(value);
        if (!identity) { refuse(res, 'COMPONENT_IDENTITY_REQUIRED', 'The request does not name its component'); return; }
        const grants = canonicalGrants(identity.dashboardApi);
        const refusal = url ? await admit(req, identity.name, { single, grants }) : 'API_NOT_REGISTERED';
        if (refusal) { refuse(res, refusal); return; }
        if (req.method === 'GET' && url.pathname === '/api/host/grants') {
          return sendJson(res, 200, { component: identity.name, dashboardApi: grants });
        }
        const grant = fullComponentGrant(req.method, req.url, grants);
        if (grant) {
          const peer = await checkPeer(req.socket, identity.name, hostAcceptedAt.get(req.socket));
          if (!identity.stale?.()) return routeFull(req, res, identity, grant, { main, root, track }, peer);
        }
        if (!identity.stale?.()) { context = hostContext(identity.name, identity.dashboardApi); break; }
        if (reads === MAX_GRANT_READS) throw Object.assign(new Error('grants kept changing'), { code: 'GRANTS_UNSETTLED' });
      }
    } catch (error) {
      if (!HOST_REFUSALS.has(error?.code)) log(`[sandbox] host component lookup failed: ${error?.code || error?.message}`);
      refuse(res, HOST_REFUSALS.has(error?.code) ? error.code : 'COMPONENT_IDENTITY_INVALID',
        'The component identity could not be confirmed');
      return;
    }
    // Nothing is awaited from the staleness check above to `track`: the grants checked are the grants tracked.
    await dispatch(routes, req, res, url, context, { single, admitted: route => track({ component: context.component,
      accounts: route.handler === 'stream' && context.actions.has('instance.accounts'),
      res, action: route.permission, events: route.handler === 'stream' ? streamEvents(context) : null }) });
  };
  if (sttStream) handler.upgrade = (req, socket, head) => {
    stripSandboxHeaders(req);
    stripCredentials(req);
    if (!isSttStreamUpgrade(req)) return socket.destroy();
    sttStream.upgrade(req, socket, head);
  };
  return handler;
}

/**
 * Whether a request admitted under `entry` (from `track`) has lost a grant it relies on now that the component's
 * actions are `actions`: its route's action, or for a stream an event kind it was receiving. The sandbox gateway
 * closes such connections when a profile changes; the host entry does the same.
 */
export function hostGrantsLost(entry, actions) {
  if (entry.accounts && !actions.has('instance.accounts')) return true;
  if (!entry.events) return !actions.has(entry.action);
  return Object.entries(STREAM_EVENT_PERMISSIONS).some(([event, permission]) => entry.events[event] && !actions.has(permission));
}

function ownerOnlyDirectory(directory) {
  try { fs.mkdirSync(directory, { mode: 0o700 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0) {
    throw Object.assign(new Error('The socket directory is not owner-only'), { code: 'unsafe_directory' });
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

async function listenOwnerSocket(directory, file, handler, upgrade, onConnection) {
  if (Buffer.byteLength(file) > 107) throw Object.assign(new Error('The internal socket path is too long'), { code: 'socket_path_too_long' });
  ownerOnlyDirectory(directory);
  await clearStaleSocket(file);
  const server = http.createServer({ maxHeaderSize: 8192, headersTimeout: 5000, requestTimeout: 0 }, (req, res) => {
    Promise.resolve().then(() => handler(req, res)).catch(error => {
      logInternalError(res, error);
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: { code: 'internal_error', message: 'Request failed' } });
      else if (!res.writableEnded) res.end();
    });
  });
  if (onConnection) server.prependListener('connection', onConnection);
  server.on('upgrade', upgrade ?? ((_req, socket) => socket.destroy()));
  server.on('clientError', (_error, socket) => socket.destroy());
  const { listenPrivate } = await loadCoreModule('private-socket.js');
  await listenPrivate(server, file);
  return server;
}

/**
 * Listen on ~/zylos/sandbox/dashboard-internal.sock (directory 0700, socket 0600). Only `handler` serves it; the
 * handler may upgrade the STT stream route. Resolves once the server accepts connections.
 */
export function listenSandboxInternal(zylosDir, handler) {
  const directory = path.join(zylosDir, 'sandbox');
  return listenOwnerSocket(directory, path.join(directory, INTERNAL_SOCKET), handler, handler.upgrade);
}

/**
 * Listen on ~/zylos/sock/dashboard.sock for host components, on the same terms as the internal socket. Core never
 * mounts this directory into a sandbox, so only host processes reach it. The handler may upgrade the STT stream route.
 */
export function listenHostComponent(zylosDir, handler, { platform = process.platform } = {}) {
  const directory = path.join(zylosDir, 'sock');
  const onConnection = platform === 'darwin' ? socket => hostAcceptedAt.set(socket, Date.now() * 1000) : undefined;
  return listenOwnerSocket(directory, path.join(directory, HOST_SOCKET), handler, handler.upgrade, onConnection);
}
