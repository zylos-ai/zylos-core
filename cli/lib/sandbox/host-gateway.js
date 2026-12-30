import { assertProfileReloadAdmission, UPGRADE_IN_PROGRESS } from './admission.js';
import { createHash } from 'node:crypto';
import { STATUS_CODES } from 'node:http';
import { isIP } from 'node:net';
import { lstat, mkdir, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { allows, deniedGrant, loadPolicy } from './policy.js';
import { openDeniedStore } from './denied-store.js';
import { dialPinnedAddress, dialThroughProxy, forwardPinnedHttp, isPublicAddress, parseAuthority, parseHttpTarget, resolvePublicAddresses } from './egress.js';
import { ingressSocketName, readSandboxRun, sandboxSocketDir, verifySandboxRunIdentity } from './run-record.js';
import { publicWebSocket } from '../caddy.js';
import { forwardPublicWeb, publicWebRequestPath } from './public-web.js';
import { hashComponentProfile, validateSandboxName } from './profile.js';
import { stagingProfileHash, stagingRegistry } from './staging.js';
import { domainRuleMatches, proxyResolves, validDomain } from '../../../skills/dashboard/public/js/wb/sandbox-profile.js';
import { recoverSandboxRuns } from './gateway-recovery.js';
import { dashboardRequestDecision, explicitSingleSession } from './dashboard-policy.js';
import { isSttStreamUpgrade, STREAM_EVENT_PERMISSIONS } from '../../../skills/dashboard/public/js/wb/dashboard-routes.js';
import { forwardDashboardUpgrade } from './gateway-backends.js';
import { guardHostRpc } from './host-rpc.js';
import { json, listen, makeServer, readJson, rpcError, tunnel } from './gateway-http.js';
import { DEFAULT_GATEWAY_RPC_LIMIT } from './limits.js';

async function privateDirectory(dir, create = false) {
  if (create) await mkdir(dir, { mode: 0o700 }).catch(error => {
    if (error.code !== 'EEXIST') throw error;
  });
  const stat = await lstat(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o700) {
    throw new Error('Expected an owner-only sandbox directory');
  }
}

const componentOf = record => record.target.slice('component:'.length);
const respond = (socket, status) => {
  if (!socket.destroyed) socket.end('HTTP/1.1 ' + status + '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
};
function respondDashboardUpgrade(socket, status, code) {
  if (code === undefined) return respond(socket, status + ' ' + STATUS_CODES[status]);
  if (socket.destroyed) return;
  const body = JSON.stringify({ code });
  socket.end([
    'HTTP/1.1 ' + status + ' ' + STATUS_CODES[status],
    'Connection: close',
    'Content-Type: application/json',
    'Content-Length: ' + Buffer.byteLength(body),
    '',
    body,
  ].join('\r\n'));
}

function streamGrants(profile, grant) {
  if (!Array.isArray(grant?.key)) return [];
  return [...new Set([...Object.values(STREAM_EVENT_PERMISSIONS), 'instance.accounts'])].map(key => ({ source: 'dashboardApi', key }))
    .filter(dependency => allows(profile, dependency));
}

const unsupported = () => { throw rpcError(501, 'SANDBOX_RPC_UNAVAILABLE'); };
const isLegacyDns = row => row.action === 'network.connect' && row.reasonCode === 'DNS_RESOLUTION_FAILED';

export async function startSandboxGateway({
  root, proxies = {}, verify = verifySandboxRunIdentity, resolve = resolvePublicAddresses, dial = dialPinnedAddress,
  dialProxy = dialThroughProxy,
  readNetworkErrors, writeNetworkErrors,
  dashboard = unsupported, hostRoutes, runHostChild, ownsGroup, upgradeAdmin,
  limits = { runs: 128, sockets: 1024, perComponent: 256, rpc: DEFAULT_GATEWAY_RPC_LIMIT },
  singleSession = () => explicitSingleSession(root),
}) {
  const directory = path.join(root, 'sandbox');
  await privateDirectory(directory, true);
  const runs = new Map();
  const profiles = new Map();
  const publicListeners = new Map();
  const socketCounts = new Map();
  const operationCounts = new Map();

  function acquire(component, category, max) {
    const id = category + ":" + component;
    const count = operationCounts.get(id) ?? 0;
    if (count >= max) throw rpcError(429, "SANDBOX_OPERATION_LIMIT");
    operationCounts.set(id, count + 1);
    return () => {
      const remaining = operationCounts.get(id) - 1;
      if (remaining) operationCounts.set(id, remaining);
      else operationCounts.delete(id);
    };
  }
  const host = guardHostRpc({ routes: hostRoutes, run: runHostChild });
  const reportNetworkWriteFailure = () => console.error('Could not persist sandbox network errors');
  const networkErrors = await openDeniedStore(path.join(directory, 'network-errors.json'), {
    read: readNetworkErrors,
    write: writeNetworkErrors,
    reportFailure: reportNetworkWriteFailure,
    onReadFailure: () => console.error('[sandbox] Could not read network-errors.json. Disk writes are disabled until restart.'),
    onInvalidContent: () => console.error('[sandbox] Invalid network-errors.json. Starting with empty network diagnostics.'),
  });
  const denied = await openDeniedStore(path.join(directory, 'denied.json'));

  async function migrateDnsHistory() {
    if (!networkErrors.writable) return;
    const legacyDns = denied.entries().filter(isLegacyDns);
    if (legacyDns.length) {
      // Persist the import and its receipt before pruning the original rows.
      const migrationId = createHash('sha256').update(JSON.stringify(legacyDns)).digest('hex');
      if (networkErrors.migrationId !== migrationId) {
        for (const row of legacyDns) {
          networkErrors.record(row.source.slice('component:'.length), {
            action: row.action, target: row.target, reasonCode: row.reasonCode, errorCode: 'UNKNOWN',
          }, row);
        }
        try {
          await networkErrors.flush({ migrationId });
        } catch {
          reportNetworkWriteFailure();
          return;
        }
      }
      await denied.prune(isLegacyDns);
    }
    if (networkErrors.migrationId) await networkErrors.flush({ migrationId: null }).catch(reportNetworkWriteFailure);
  }
  await migrateDnsHistory();
  const loggedDns = new Set();
  let sockets = 0;
  let adminSockets = 0;
  let tail = Promise.resolve();
  let stopping = false;

  function serialize(operation) {
    const job = tail.then(operation);
    tail = job.catch(() => {});
    return job;
  }

  function current(run) {
    return run.staging ?? profiles.get(run.component);
  }

  async function admitOperation(run, socket, grant, rejection, errorCode = 'SANDBOX_PERMISSION_DENIED') {
    const state = current(run);
    if (stopping || socket.destroyed || runs.get(run.record.id) !== run || state.suspended) {
      throw rpcError(403, 'SANDBOX_SUSPENDED');
    }
    if (!allows(state.profile, grant)) {
      if (!run.staging && state.profile?.enabled) denied.record(run.component, rejection);
      throw rpcError(403, errorCode);
    }
    const record = await readSandboxRun(root, run.record.id);
    const identity = await verify(record);
    if (record.state !== 'running' || record.profileHash !== run.record.profileHash ||
        record.staging !== run.record.staging || record.runnerPid !== run.record.runnerPid || record.runnerPidStartTime !== run.record.runnerPidStartTime ||
        identity.status !== 'live' || identity.runner !== 'verified') {
      throw rpcError(403, 'SANDBOX_RUN_UNVERIFIED');
    }
    return state.version;
  }

  function assertCurrent(run, socket, grant, version) {
    const state = current(run);
    if (stopping || socket.destroyed || runs.get(run.record.id) !== run || state.suspended ||
        !allows(state.profile, grant) || (run.operations.get(socket)?.proxied && !proxyResolves(state.profile, grant.key))) {
      throw rpcError(403, 'SANDBOX_POLICY_CHANGED');
    }
    if (state.version !== version) {
      const operation = run.operations.get(socket);
      if (operation && !operation.streaming) operation.dependencies = streamGrants(state.profile, grant);
    }
    return state;
  }

  function track(run, socket, grant) {
    const dependencies = streamGrants(current(run).profile, grant);
    run.operations.set(socket, { grant, dependencies });
    socket.once('close', () => run.operations.delete(socket));
  }

  async function openEgress(run, socket, { domain, port }, signal, proxy) {
    const release = acquire(run.component, 'connect', limits.rpc);
    let upstream;
    try {
      const grant = { source: 'network', key: domain };
      const rejection = { action: 'network.connect', target: domain, grantable: !isIP(domain) };
      const nonPublic = (isIP(domain) && !isPublicAddress(domain)) || domain === 'localhost' || domain.endsWith('.localhost');
      if (run.staging) {
        const { registry, domains } = run.staging;
        const allowed = domain === registry.hostname
          ? port === Number(registry.port || 443)
          : domains.some(rule => domainRuleMatches(rule, domain));
        if (!allowed) {
          if (!nonPublic) {
            denied.record(run.component, { ...rejection, reasonCode: 'STAGING_NOT_ALLOWED', grantable: false });
            try { await denied.flush(); }
            catch { console.error('Could not persist staging sandbox denial'); }
          }
          throw rpcError(403, 'SANDBOX_PERMISSION_DENIED');
        }
      }
      track(run, socket, grant);
      // RFC 6761 reserves .localhost for loopback; refuse it before any resolver, ours or the proxy's, sees it.
      if (nonPublic) {
        if (!run.staging && current(run).profile?.enabled) {
          denied.record(run.component, { ...rejection, grantable: false, reasonCode: 'NON_PUBLIC_ADDRESS' });
        }
        throw rpcError(403, 'NON_PUBLIC_ADDRESS');
      }
      const version = await admitOperation(run, socket, grant, rejection);
      const check = () => assertCurrent(run, socket, grant, version);
      if (proxy && !isIP(domain) && proxyResolves(check().profile, domain)) {
        // The owner chose to let the upstream proxy resolve this listed name; see proxyResolves.
        run.operations.get(socket).proxied = true;
        signal.throwIfAborted();
        upstream = await dialProxy(domain, port, { proxy, signal });
        check();
        return { upstream, check };
      }
      check();
      let addresses;
      try { addresses = await resolve(domain); }
      catch (error) {
        const code = error?.code;
        const recordFailure = !run.staging && current(run).profile?.enabled;
        if (code === 'NON_PUBLIC_ADDRESS') {
          if (recordFailure) denied.record(run.component, { ...rejection, grantable: false, reasonCode: code });
          throw rpcError(403, code);
        }
        const reasonCode = 'DNS_RESOLUTION_FAILED';
        if (recordFailure) {
          const errorCode = typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,31}$/.test(code) ? code : 'UNKNOWN';
          const id = networkErrors.record(run.component, { ...rejection, reasonCode, errorCode });
          if (!loggedDns.has(id)) {
            loggedDns.add(id);
            console.error(`[sandbox] DNS resolution failed: component=${run.component} domain=${domain} code=${errorCode}`);
          }
        }
        throw rpcError(502, reasonCode);
      }
      check();
      signal.throwIfAborted();
      upstream = await dial(addresses[0], port, { proxy, signal });
      check();
      return { upstream, check };
    } catch (error) {
      upstream?.destroy();
      throw error;
    } finally {
      release();
    }
  }

  async function connect(run, request, socket, head) {
    socket.on('error', () => socket.destroy());
    socket.pause();
    const controller = new AbortController();
    socket.once('close', () => controller.abort());
    try {
      const { upstream } = await openEgress(run, socket, parseAuthority(request.url), controller.signal, proxies.connect);
      tunnel(socket, upstream, head, 'HTTP/1.1 200 Connection Established\r\n\r\n');
    } catch (error) {
      respond(socket, error.status === 403 ? '403 Forbidden' : error.status === 429 ? '429 Too Many Requests' : '502 Bad Gateway');
    }
  }

  async function forwardHttp(run, req, res) {
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    let target;
    try { target = parseHttpTarget(req.url); }
    catch { throw rpcError(400, 'INVALID_HTTP_PROXY_TARGET'); }
    const { upstream, check } = await openEgress(run, req.socket, target, controller.signal, proxies.http);
    await forwardPinnedHttp(req, res, target, upstream, controller.signal, () => {
      check();
      req.socket.gatewayReady();
    });
  }

  async function dashboardOperation(run, req, socket, handler, signal) {
    const grants = current(run).profile?.dashboardApi ?? [];
    const { grant, target, reasonCode, groups } = dashboardRequestDecision(req.method, req.url, run.component, { singleSession, grants });
    const rejection = { action: 'dashboard.api', target };
    if (!grant) {
      if (!run.staging && current(run).profile?.enabled) denied.record(run.component, { ...rejection, grantable: false, reasonCode });
      throw rpcError(403, reasonCode);
    }
    const release = acquire(run.component, 'dashboard', limits.rpc);
    try {
      for (const group of groups ?? []) {
        if (!ownsGroup || !await ownsGroup(run.component, group)) {
          if (!run.staging && current(run).profile?.enabled) denied.record(run.component,
            { ...rejection, grantable: false, reasonCode: 'CROSS_CHANNEL_FORBIDDEN' });
          throw rpcError(403, 'CROSS_CHANNEL_FORBIDDEN');
        }
      }
      track(run, socket, grant);
      const version = await admitOperation(run, socket, grant, { ...rejection, reasonCode: 'API_NOT_ALLOWED' });
      const check = () => assertCurrent(run, socket, grant, version);
      const actions = () => [...new Set(check().profile.dashboardApi.filter(grant => !grant.scope ||
        grant.scope.channel === run.component).map(grant => grant.action))].sort();
      await handler({
        component: run.component, key: grant.key, actions, signal, req, check, grants: () => check().profile.dashboardApi,
        ready: sentActions => {
          const state = check();
          if (sentActions.join(',') !== actions().join(',')) return false;
          const op = run.operations.get(socket);
          op.dependencies = state.profile.dashboardApi.map(({ action, scope }) => ({ source: 'dashboardApi', key: action, scope }));
          op.streaming = true;
          socket.gatewayReady();
          return true;
        },
        crossChannel: () => denied.record(run.component, { ...rejection, grantable: false, reasonCode: 'CROSS_CHANNEL_FORBIDDEN' }),
      });
    } finally {
      release();
    }
  }

  async function rpc(run, req, res) {
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    await dashboardOperation(run, req, req.socket, request => dashboard({ ...request, res }), controller.signal);
  }

  async function dashboardUpgrade(run, req, socket, head) {
    const controller = new AbortController();
    const disconnect = () => controller.abort();
    const socketError = () => socket.destroy();
    socket.once('close', disconnect);
    socket.on('error', socketError);
    try {
      await dashboardOperation(run, req, socket, request => forwardDashboardUpgrade(root, request, head, {
        ready() {
          // The lifetime of this tunnel depends only on the STT grant.
          run.operations.get(socket).streaming = true;
          socket.off('close', disconnect);
        },
        refuse: status => respondDashboardUpgrade(socket, status),
      }), controller.signal);
    } catch (error) {
      respondDashboardUpgrade(socket, error.status ?? 500, error.status ? error.code : 'GATEWAY_ERROR');
    } finally {
      socket.off('close', disconnect);
      // A socket ending with an HTTP error may still emit an error before close.
      socket.once('close', () => socket.off('error', socketError));
    }
  }

  function accept(component, socket) {
    const count = socketCounts.get(component) ?? 0;
    if (stopping || sockets >= limits.sockets || count >= limits.perComponent) return false;
    sockets += 1;
    socketCounts.set(component, count + 1);
    socket.once('close', () => {
      sockets -= 1;
      const remaining = socketCounts.get(component) - 1;
      if (remaining) socketCounts.set(component, remaining);
      else socketCounts.delete(component);
    });
    return true;
  }

  async function dropRun(id) {
    const run = runs.get(id);
    if (!run) return;
    runs.delete(id);
    for (const [socket, operation] of run.operations) {
      if (operation.grant.source === 'publicWeb') socket.destroy();
    }
    await Promise.all(run.listeners.map(listener => listener.close()));
  }

  async function register(id, { recovering = false } = {}) {
    validateSandboxName(id);
    const record = await readSandboxRun(root, id);
    const identity = await verify(record);
    if (!['admitted', 'running'].includes(record.state) || identity.status !== 'live' || identity.runner !== 'verified') {
      throw rpcError(403, 'SANDBOX_RUN_UNVERIFIED');
    }
    const registered = runs.has(id);
    if (registered && recovering) return;
    if (!registered && runs.size >= limits.runs) throw rpcError(429, 'SANDBOX_RUN_LIMIT');
    const component = componentOf(record);
    let profile, staging;
    const cached = profiles.get(component);
    if (record.staging) {
      const registry = stagingRegistry(root);
      const domains = record.stagingDomains === undefined ? [] : record.stagingDomains;
      if (!Array.isArray(domains) || !domains.every(validDomain) ||
          stagingProfileHash(root, record.staging, registry, domains) !== record.profileHash) {
        throw rpcError(403, 'SANDBOX_PROFILE_CHANGED');
      }
      staging = { registry, domains, version: 1, profile: { enabled: true, network: { allowDomains: [registry.hostname, ...domains] } } };
    } else {
      try { profile = await loadPolicy(root, component); }
      catch (error) { if (!recovering) throw error; }
      if (!recovering && (!profile.enabled ||
          (record.state === 'admitted' && hashComponentProfile(profile) !== record.profileHash) ||
          (cached && (cached.suspended || JSON.stringify(cached.profile) !== JSON.stringify(profile))))) {
        throw rpcError(403, 'SANDBOX_PROFILE_CHANGED');
      }
    }
    // A run recovered at startup must still pass the normal profile checks.
    if (registered) return;
    const dir = sandboxSocketDir(root, id);
    await privateDirectory(path.dirname(dir));
    await privateDirectory(dir);
    const run = { component, record, staging, operations: new Map(), listeners: [] };
    const admit = socket => accept(component, socket);
    const servers = [
      ['egress.sock', makeServer((req, res) => forwardHttp(run, req, res), { admit, connect: (...args) => void connect(run, ...args) })],
    ];
    if (!staging) servers.push(
      ['dashboard.sock', makeServer((req, res) => rpc(run, req, res), {
        admit,
        upgrade(req, socket, head) {
          if (req.headers.upgrade?.toLowerCase() !== 'websocket' || !isSttStreamUpgrade(req)) return socket.destroy();
          void dashboardUpgrade(run, req, socket, head);
        },
      })],
      ['host.sock', makeServer((req, res) => host(run.component, req, res, {
        async admit(grant, action, rejection) {
          track(run, req.socket, grant);
          const refused = { action, target: grant.key, reasonCode: 'RPC_NOT_ALLOWED' };
          const version = await admitOperation(run, req.socket, grant, {
            ...refused, grantable: deniedGrant(refused)?.source === grant.source, ...rejection,
          }, rejection?.reasonCode);
          assertCurrent(run, req.socket, grant, version);
        },
        deny(action, code) {
          if (!run.staging && current(run).profile?.enabled) denied.record(run.component,
            { action, target: action, reasonCode: code, grantable: false });
          throw rpcError(403, code);
        },
      }), { admit })],
    );
    if (!staging && !cached) profiles.set(component, { profile, version: 1, suspended: !profile });
    runs.set(id, run);
    try {
      if (!staging) await syncPublicListener(component, profile);
      for (const [name, listener] of servers) {
        run.listeners.push(listener);
        await listen(listener.server, path.join(dir, name));
      }
    } catch (error) {
      await dropRun(id);
      throw error;
    }
  }

  async function requestPublicWeb(component, req, res, head) {
    const socket = req.socket;
    const key = req.headers['x-zylos-public-route'];
    const grant = { source: 'publicWeb', key };
    const state = profiles.get(component);
    let status = 404;
    try {
      if (state?.suspended || !allows(state?.profile, grant)) {
        if (typeof key === 'string' && state?.profile?.enabled) {
          denied.record(component, { action: 'publicWeb.request', target: key, grantable: false, reasonCode: 'ROUTE_NOT_ALLOWED' });
        }
        throw rpcError(status, 'ROUTE_NOT_FOUND');
      }
      status = 503;
      const requestPath = publicWebRequestPath(req.url);
      if (requestPath === null) throw rpcError(400, 'INVALID_REQUEST_TARGET');
      const run = [...runs.values()].findLast(run => run.component === component && run.record.publicWebRoutes?.includes(key));
      if (!run) throw rpcError(status, 'SANDBOX_UNAVAILABLE');
      const operation = run.operations.get(socket);
      if (operation) {
        if (operation.grant.key !== key && !operation.dependencies.some(existing => existing.key === key)) {
          operation.dependencies.push(grant);
        }
      } else {
        track(run, socket, grant);
        Object.assign(run.operations.get(socket), { streaming: true });
      }
      const version = await admitOperation(run, socket, grant, { action: 'publicWeb.request', target: key, grantable: false });
      const check = () => assertCurrent(run, socket, grant, version);
      check();
      await forwardPublicWeb(req, { res, head, socketPath: path.join(run.record.socketDir, ingressSocketName), requestPath, check });
    } catch (error) {
      if (error.status === 400) status = 400;
      if (res?.headersSent) res.destroy();
      else if (res) json(res, status, { code: status === 404 ? 'ROUTE_NOT_FOUND' : 'SANDBOX_UNAVAILABLE' });
      else respond(socket, { 400: '400 Bad Request', 404: '404 Not Found', 503: '503 Service Unavailable' }[status]);
    }
  }

  async function closePublicListener(component) {
    const listener = publicListeners.get(component);
    publicListeners.delete(component);
    await listener?.close();
  }

  async function syncPublicListener(component, profile) {
    if (!profile?.enabled || !profile.publicWeb?.enabled) return closePublicListener(component);
    const installed = await readFile(path.join(root, '.zylos/components.json'), 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (installed !== undefined && !Object.hasOwn(JSON.parse(installed), component)) return closePublicListener(component);
    if (publicListeners.has(component)) return;
    await privateDirectory(path.join(directory, 'web'), true);
    const listener = makeServer((req, res) => requestPublicWeb(component, req, res), {
      admit: socket => accept(component, socket),
      keepAlive: true,
      bodyTimeout: 0,
      upgrade: (req, socket, head) => {
        if (req.headers.upgrade?.toLowerCase() === 'websocket') void requestPublicWeb(component, req, undefined, head);
        else socket.destroy();
      },
    });
    publicListeners.set(component, listener);
    try { await listen(listener.server, publicWebSocket(root, component)); }
    catch (error) {
      await closePublicListener(component);
      throw error;
    }
  }

  function applyState(component, profile, suspended) {
    const old = profiles.get(component);
    const state = { profile, version: (old?.version ?? 0) + 1, suspended };
    profiles.set(component, state);
    for (const run of runs.values()) {
      if (run.staging || run.component !== component) continue;
      for (const [socket, { grant, dependencies, streaming, proxied }] of run.operations) {
        if (!allows(profile, grant) || (proxied && !proxyResolves(profile, grant.key)) ||
            (streaming && dependencies.some(dependency => !allows(profile, dependency)))) socket.destroy();
      }
    }
    return state;
  }

  async function suspend(component) {
    const state = applyState(component, undefined, true);
    await closePublicListener(component);
    return state;
  }

  async function apply(component) {
    try {
      const profile = await loadPolicy(root, component).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      const state = applyState(component, profile, false);
      await syncPublicListener(component, profile);
      return { component, state };
    } catch (failure) {
      return { component, state: await suspend(component), failure };
    }
  }

  async function profileNames() {
    const files = await readdir(path.join(directory, 'profiles/components')).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return [];
    });
    return files.filter(file => /^[a-z0-9][a-z0-9._-]{0,95}\.json$/.test(file)).map(file => file.slice(0, -5));
  }

  async function reload(source, opId) {
    let names;
    if (source !== undefined) {
      if (typeof source !== 'string' || !source.startsWith('component:')) {
        throw rpcError(400, 'INVALID_SANDBOX_SOURCE');
      }
      try { names = [validateSandboxName(source.slice('component:'.length))]; }
      catch { throw rpcError(400, 'INVALID_SANDBOX_SOURCE'); }
    } else {
      const installed = await profileNames().catch(async error => {
        await Promise.all([...profiles.keys()].map(suspend));
        throw error;
      });
      names = [...new Set([...profiles.keys(), ...denied.components(), ...installed])];
    }
    for (const component of names) assertProfileReloadAdmission(root, component, opId);
    const applied = new Map();
    for (const component of names) {
      const result = await apply(component);
      applied.set(component, result);
    }
    try {
      await denied.prune(row => {
        if (isLegacyDns(row)) return false;
        const result = applied.get(row.source.slice('component:'.length));
        if (!result || result.failure) return false;
        return !result.state.profile?.enabled || allows(result.state.profile, deniedGrant(row));
      });
    } catch (error) {
      await Promise.all([...applied.keys()].map(suspend));
      throw error;
    }
    if ([...applied.values()].some(result => result.failure)) throw rpcError(503, 'GATEWAY_APPLY_FAILED');
    return { sources: [...applied.values()].map(({ component, state }) => ({
      source: 'component:' + component, profileVersion: state.version, suspended: state.suspended,
    })) };
  }

  let initialized = false;
  const admin = makeServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/admin/health') {
      return json(res, initialized && !stopping ? 200 : 503, { ok: initialized && !stopping });
    }
    if (upgradeAdmin && req.method === 'POST' && req.url.startsWith('/admin/upgrade/')) {
      const body = await readJson(req).catch(() => { throw rpcError(400, 'INVALID_GATEWAY_REQUEST'); });
      const { status, ...result } = upgradeAdmin(req.url, body);
      return json(res, status, { ok: true, ...result });
    }
    if (req.method !== 'POST' || !['/admin/register', '/admin/unregister', '/admin/reload'].includes(req.url)) {
      throw rpcError(404, 'ROUTE_NOT_FOUND');
    }
    const body = await readJson(req).catch(() => { throw rpcError(400, 'INVALID_GATEWAY_REQUEST'); });
    await serialize(async () => {
      if (stopping || req.socket.destroyed) return;
      if (req.url === '/admin/register') {
        await register(body.id);
        json(res, 200, { ok: true });
      } else if (req.url === '/admin/unregister') {
        await dropRun(validateSandboxName(body.id));
        json(res, 200, { ok: true });
      } else {
        try { json(res, 200, { ok: true, ...await reload(body.source, body.opId) }); }
        catch (error) {
          if (error.code === UPGRADE_IN_PROGRESS) json(res, 409, { error: error.code });
          else if (error.status === 400) json(res, 400, { error: error.code });
          else json(res, 503, { error: 'GATEWAY_RELOAD_FAILED', reason: 'GATEWAY_APPLY_FAILED' });
        }
      }
    });
  }, { admit: socket => {
    if (adminSockets >= 16) return false;
    adminSockets += 1;
    socket.once('close', () => { adminSockets -= 1; });
    return true;
  } });

  // Hold the admin socket before touching stale per-run sockets. Requests
  // arriving during recovery line up behind the startup transaction.
  const recovery = serialize(async () => {
    await listen(admin.server, path.join(directory, 'admin.sock'));
    await recoverSandboxRuns({ root, verify, register: id => register(id, { recovering: true }) });
    for (const component of await profileNames()) {
      if (!profiles.has(component)) await apply(component);
    }
  });
  try { await recovery; } catch (error) {
    await admin.close();
    await Promise.all([...runs.keys()].map(dropRun));
    await Promise.all([...publicListeners.keys()].map(closePublicListener));
    throw error;
  }

  initialized = true;

  async function reap() {
    for (const [id, run] of runs) {
      try {
        const record = await readSandboxRun(root, id);
        const identity = await verify(record);
        if (['admitted', 'running'].includes(record.state) && record.runnerPid === run.record.runnerPid &&
            record.runnerPidStartTime === run.record.runnerPidStartTime &&
            identity.status === 'live' && identity.runner === 'verified') continue;
      } catch { /* A missing or invalid run can no longer own sockets. */ }
      await dropRun(id);
    }
  }
  let reaping = false;
  const timer = setInterval(() => {
    if (reaping) return;
    reaping = true;
    serialize(reap).catch(() => {}).finally(() => { reaping = false; });
  }, 5000);
  timer.unref();
  return {
    async close() {
      stopping = true;
      clearInterval(timer);
      await admin.close();
      await tail;
      await Promise.all([...runs.keys()].map(dropRun));
      await Promise.all([...publicListeners.keys()].map(closePublicListener));
      await Promise.all([denied.close(), networkErrors.close({ pending: true }).catch(reportNetworkWriteFailure)]);
    },
  };
}
