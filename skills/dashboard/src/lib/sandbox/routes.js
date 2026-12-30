import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { readJsonBody, sendJson } from '../http.js';
import { isSameOriginRequest } from '../request-origin.js';
import { listErrorBody, parseListQuery } from '../list-query.js';
import { componentSkillDir, readComponents } from '../components-skills/catalog.js';
import {
  ProfileError, defaultProfile, deniedGrant, grantKey, dashboardApiAction, inferQuotaStatus, lookupDeniedGrant, profileChanges,
  requestedGrants, validIdentifier, validateProfile, withGrant,
} from '../../../public/js/wb/sandbox-profile.js';
import { readDenied, readNetworkErrors, readProfile, readRuns, writeProfile } from './files.js';
import { isolationState } from './state.js';

// The component sandbox control plane. The owner's password session and admin API keys may use it (an admin key
// already holds every other host-management route, and is how one Dashboard manages other agents through the Fleet
// proxy); read and custom keys are refused. A sandboxed component never reaches it: its Dashboard socket refuses
// /api/sandbox/* and it is never given an admin key.

const NAME = '[^/]+';
const ROUTES = [
  ['GET', /^\/api\/sandbox\/support$/, 'support'],
  ['GET', /^\/api\/sandbox\/components$/, 'list'],
  ['GET', new RegExp(`^/api/sandbox/components/(${NAME})$`), 'detail'],
  ['PUT', new RegExp(`^/api/sandbox/components/(${NAME})$`), 'save'],
  ['POST', new RegExp(`^/api/sandbox/components/(${NAME})/restart$`), 'restart'],
  ['POST', new RegExp(`^/api/sandbox/components/(${NAME})/switch$`), 'switch'],
  ['POST', /^\/api\/sandbox\/reload$/, 'reload'],
  ['POST', /^\/api\/sandbox\/gateway\/restart$/, 'gateway-restart'],
  ['GET', /^\/api\/sandbox\/denied$/, 'denied'],
  ['GET', /^\/api\/sandbox\/network-errors$/, 'network-errors'],
  ['POST', new RegExp(`^/api/sandbox/denied/(${NAME})/grant$`), 'grant'],
];

export const isSandboxPath = pathname => pathname === '/api/sandbox' || String(pathname).startsWith('/api/sandbox/');

/**
 * Owner password session or admin API key. A browser session's writes must also come from this Dashboard's own page;
 * an admin key's writes carry no browser Origin and need none.
 */
export function sandboxRouteAccess(req, auth) {
  const context = auth.resolveAuthContext(req);
  if (!context) return { status: 401, error: 'authentication_required' };
  if (context.kind !== 'cookie' && context.scope !== 'admin') return { status: 403, error: 'insufficient_scope', required: 'admin' };
  if (context.kind === 'cookie' && !['GET', 'HEAD'].includes(req.method) && !isSameOriginRequest(req)) {
    return { status: 403, error: 'same_origin_required' };
  }
  return null;
}

function matchRoute(method, pathname) {
  let pathMatched = false;
  for (const [routeMethod, pattern, route] of ROUTES) {
    const match = pathname.match(pattern);
    if (!match) continue;
    pathMatched = true;
    if (routeMethod !== method) continue;
    let param = null;
    if (match[1] !== undefined) { try { param = decodeURIComponent(match[1]); } catch { param = null; } }
    return { route, param };
  }
  return { route: null, pathMatched };
}

const FAILURES = {
  components_unreadable: 'Could not read the installed components.',
  UPGRADE_IN_PROGRESS: 'The component is being upgraded.',
  profile_unreadable: 'The saved sandbox profile could not be read.',
  denied_unreadable: 'The denied request list could not be read.',
  auto_upgrade_ack_required: 'Acknowledge the automatic upgrade risk before granting this request.',
  restart_failed: 'The restart did not finish.',
  sandbox_switch_required: 'Use the sandbox switch flow to enable sandboxing for this component.',
  switch_not_eligible: 'This component cannot switch to Sandbox.',
  already_sandboxed: 'This component is already assigned to the sandbox.',
  operation_in_progress: 'A component operation is already in progress.',
  UPGRADE_STATE_UNREADABLE: 'Cannot verify Core upgrade state. Retry when the state is readable.',
  bin_conflict: 'A host command with the same name already exists.',
  switch_tasks_changed: 'The scheduled tasks changed. Review the switch preview again.',
  switch_items_changed: 'The sandbox permissions changed. Review them again.',
  switch_start_failed: 'The sandbox switch worker did not start.',
  unknown_item: 'A declined item is not available for this switch.',
  probe_failed: 'The sandbox support check did not finish.',
};
const RELOAD_MESSAGE = {
  GATEWAY_APPLY_FAILED: 'The sandbox gateway did not apply the change.',
  GATEWAY_UNREACHABLE: 'The sandbox gateway is not running, so the change is not in force.',
  GATEWAY_RELOAD_TIMEOUT: 'The sandbox gateway did not confirm the change; old grants and connections may still be in force.',
};

function fail(res, status, code, extra = {}) {
  sendJson(res, status, { error: { code, message: FAILURES[code] ?? code, ...extra } });
}

function failAdmission(res, { code, phase, waiting }) {
  if (code === 'UPGRADE_STATE_UNREADABLE') {
    fail(res, 503, code);
    return true;
  }
  if (code === 'UPGRADE_IN_PROGRESS') {
    fail(res, 409, code, {
      ...(phase !== undefined && { phase, message: 'Core is being upgraded.' }),
      ...(waiting !== undefined && { waiting }),
    });
    return true;
  }
  if (code === 'operation_in_progress') {
    fail(res, 409, code);
    return true;
  }
  return false;
}

/**
 * Dependencies of the sandbox routes. Core provides profile validation, the support probe, and gateway lifecycle
 * operations. The gateway client manages socket requests, and `restartService(name)` restarts one PM2 service.
 * `profileSaved(name)` runs after each profile write. `hostGrants(name)` returns the Dashboard API grants the component
 * holds while it runs on the host, or null when it has none to report.
 */
export function createSandboxRoutes({ auth, zylosDir, loadCore, validateCoreProfile, probe, gateway, restartService,
  gatewayNeeded, ensureGateway, stopGatewayIfIdle, previewSwitch, componentOperations,
  launchSwitchWorker, switchClaimTimeoutMs = 10_000, profileSaved = async () => {}, hostGrants = async () => null,
  reconcilePublicRoutes = async () => undefined, proxyWarning = async () => null, updateSandboxProfile, controlTarget = async () => null,
  withAdmission = async (_name, operation) => operation?.(), home = os.homedir(), now = () => new Date(), log = message => console.error(message), liveRun }) {
  let parseSkillMd = null;
  async function skillParser() {
    if (!parseSkillMd) ({ parseSkillMd } = await loadCore());
    return parseSkillMd;
  }

  // A restart waits until the current profile write and its side effects finish.
  let writing = Promise.resolve();
  const serialize = task => {
    const run = writing.then(task, task);
    writing = run.catch(() => {});
    return run;
  };

  function components(res) {
    try { return readComponents(zylosDir); }
    catch (error) { log(`[sandbox] components_unreadable: ${error.message}`); fail(res, 503, 'components_unreadable'); return null; }
  }
  function registered(res, registry, name) {
    if (typeof name === 'string' && validIdentifier(name) && Object.hasOwn(registry, name)) return name;
    sendJson(res, 404, { error: { code: 'unknown_component', message: 'This component is not installed.' } });
    return null;
  }
  function savedProfile(res, name) {
    try { return { profile: readProfile(zylosDir, name) }; }
    catch (error) { log(`[sandbox] profile_unreadable ${name}: ${error.message}`); fail(res, 503, 'profile_unreadable'); return null; }
  }
  const isolation = (name, profile) => {
    try { return isolationState(profile, readRuns(zylosDir, name), liveRun); }
    catch (error) { log(`[sandbox] run records unreadable for ${name}: ${error.message}`); return { state: 'unknown', lastError: null, run: null }; }
  };

  // The Dashboard API grants a host component holds whatever its profile says: the non-sensitive actions its SKILL.md
  // requests. Unchecking one in the profile does not take it away on the host; once the component is in the sandbox
  // only the profile counts, so a sandboxed component reports none.
  async function hostDefaults(name, profile) {
    if (profile?.enabled) return null;
    try {
      const grants = await hostGrants(name);
      if (!Array.isArray(grants)) return null;
      const own = new Set((profile ?? defaultProfile(name)).dashboardApi.map(grantKey));
      const sandbox = (await frontmatter(name, readComponents(zylosDir)[name]))?.sandbox;
      const requested = new Set(requestedGrants(sandbox, name).dashboardApi
        .filter(grant => dashboardApiAction(grant.action)?.hostDefault).map(grantKey));
      return grants.filter(grant => !own.has(grantKey(grant)) || requested.has(grantKey(grant)));
    } catch (error) {
      log(`[sandbox] host grants unreadable for ${name}: ${error.message}`);
      return null;
    }
  }

  async function frontmatter(name, record) {
    try { return (await skillParser())(componentSkillDir(zylosDir, name, record))?.frontmatter ?? null; }
    catch { return null; }
  }

  // Contract checks here, then Core's own checks; Core without the sandbox refuses every write.
  async function checkedProfile(res, body, name) {
    let profile;
    try { profile = validateProfile(body, { name }); }
    catch (error) {
      if (!(error instanceof ProfileError)) throw error;
      sendJson(res, 400, { error: { code: 'invalid_profile', message: error.message, field: error.field, reason: error.code } });
      return null;
    }
    try { await validateCoreProfile(profile, name); }
    catch (error) {
      sendJson(res, 400, { error: { code: 'invalid_profile', message: String(error?.message ?? 'Invalid sandbox profile'), reason: error?.code ?? null,
        ...(error?.route && { field: 'publicWeb.routes', route: error.route }) } });
      return null;
    }
    return profile;
  }

  async function reloadGateway(source, enabled) {
    try {
      const needed = await gatewayNeeded();
      if (enabled === true || (enabled === undefined && needed)) {
        await ensureGateway();
      } else if (!needed && !await gateway.healthy()) {
        return { ok: true };
      }
      return await gateway.reload(source);
    } catch {
      log('[sandbox] could not prepare or reload the sandbox gateway');
      return { ok: false, reason: 'GATEWAY_RELOAD_TIMEOUT' };
    }
  }

  // Write, then ask the gateway to apply it for this component. The file stays written when the reload fails.
  async function readProxyWarning() {
    try { return await proxyWarning(); }
    catch {
      log('[sandbox] could not check upstream proxy settings');
      return null;
    }
  }

  async function saveAndReload(res, name, before, profile, extra = {}) {
    const changes = profileChanges(before ?? defaultProfile(name), profile);
    const unassigning = before?.enabled === true && !profile.enabled;
    let reloaded;
    let caddy;
    try {
      if (unassigning) {
        await withAdmission(name);
        try {
          const result = await updateSandboxProfile(name, profile);
          profile = result.profile;
          caddy = result.caddy;
          reloaded = { ok: result.ok, reason: result.reason, gateway: { status: result.status, error: result.error } };
        } finally {
          await notifyProfileSaved(name);
        }
      } else {
        await withAdmission(name, () => {
          if (profile.enabled && !readProfile(zylosDir, name)?.enabled) {
            throw Object.assign(new Error(FAILURES.sandbox_switch_required), { code: 'sandbox_switch_required' });
          }
          writeProfile(zylosDir, profile);
        });
        await notifyProfileSaved(name);
        reloaded = await reloadGateway(`component:${name}`, profile.enabled);
        if (changes.boundary.includes('publicWeb')) {
          try { caddy = await reconcilePublicRoutes(name); }
          catch (error) { caddy = { success: false, error: error.message }; }
        }
      }
    }
    catch (error) {
      if (failAdmission(res, error)) return;
      if (!['bin_conflict', 'sandbox_switch_required'].includes(error.code)) throw error;
      fail(res, 409, error.code);
      return;
    }
    if (caddy) caddy = { success: caddy.success, action: caddy.action, error: caddy.error, notice: caddy.notice };
    const state = isolation(name, profile);
    const effect = changes.boundary.length && (!unassigning || state.state !== 'unisolated') ? 'restart_required' : 'immediate';
    const warning = profile.enabled && !before?.enabled ? await readProxyWarning() : null;
    const payload = { profile, changes, effect, isolation: state, ...(warning && { proxyWarning: warning }),
      hostDefaults: await hostDefaults(name, profile), ...(caddy && { caddy }), ...extra };
    if (reloaded.ok) { sendJson(res, 200, { ok: true, ...payload }); return; }
    if (reloaded.gateway?.status === 409 && reloaded.gateway.error === 'UPGRADE_IN_PROGRESS') {
      sendJson(res, 409, { ...payload, error: { code: 'UPGRADE_IN_PROGRESS', message: FAILURES.UPGRADE_IN_PROGRESS, saved: true } });
      return;
    }
    sendJson(res, 503, { ...payload, error: { code: 'GATEWAY_RELOAD_FAILED', message: RELOAD_MESSAGE[reloaded.reason],
      reason: reloaded.reason, saved: true, ...(reloaded.gateway ? { gateway: reloaded.gateway } : {}) } });
  }

  function notifyProfileSaved(name) {
    return profileSaved(name).catch(error => log(`[sandbox] host grants not reapplied for ${name}: ${error.message}`));
  }

  async function currentNoticeHost(entry, name) {
    try {
      const target = await controlTarget(name, entry.target);
      return target?.hostedSource === entry.target ? target.sessionGroup : null;
    } catch (error) {
      log(`[sandbox] hosted control target unavailable: ${error.message}`);
      return null;
    }
  }

  async function body(req, res, { allowEmpty = false } = {}) {
    try {
      const value = await readJsonBody(req, 64 * 1024, { allowEmpty });
      if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    } catch (error) {
      if (error.status === 413) { sendJson(res, 413, { error: 'payload_too_large' }); return null; }
    }
    sendJson(res, 400, { error: 'invalid_request' });
    return null;
  }

  async function support(res) {
    let result;
    try { result = await probe(); }
    catch (error) {
      log(`[sandbox] probe_failed: ${error?.message ?? error}`);
      fail(res, 502, 'probe_failed');
      return;
    }
    const text = (value, max) => (typeof value === 'string' ? value.slice(0, max) : null);
    sendJson(res, 200, result?.ok === true
      ? { status: 'supported', code: null, executable: text(result.executable, 256), repair: null, checkedAt: now().toISOString() }
      : { status: 'unsupported', code: text(result?.code, 64) ?? 'UNKNOWN', repair: text(result?.repair, 4000),
        exitCode: Number.isInteger(result?.exitCode) ? result.exitCode : null, stderr: text(result?.stderr, 4000),
        checkedAt: now().toISOString() });
  }

  return async function handleSandboxRoutes(req, res, url) {
    if (!isSandboxPath(url.pathname)) return false;
    const denied = sandboxRouteAccess(req, auth);
    if (denied) { const { status, ...rest } = denied; sendJson(res, status, rest); return true; }
    const method = req.method === 'HEAD' ? 'GET' : req.method;
    const { route, param, pathMatched } = matchRoute(method, url.pathname);
    if (!route) { sendJson(res, pathMatched ? 405 : 404, { error: pathMatched ? 'method_not_allowed' : 'not_found' }); return true; }

    if (route === 'support') { await support(res); return true; }

    if (route === 'network-errors') {
      let query;
      try { query = parseListQuery(route, url.searchParams, { include: ['total'] }); }
      catch (error) { sendJson(res, error.statusCode, listErrorBody(error)); return true; }

      const rows = (await readNetworkErrors(zylosDir)).map(item => ({ item, time: Date.parse(item.lastSeen) }));
      const compare = (left, right) => right.time - left.time || left.item.id.localeCompare(right.item.id);
      rows.sort(compare);
      const [time, id] = query.after ?? [];
      const remaining = query.after === null ? rows : rows.filter(row => compare(row, { time, item: { id } }) > 0);
      const page = remaining.slice(0, query.limit);
      const last = page.at(-1);
      sendJson(res, 200, {
        items: page.map(({ item }) => item),
        nextCursor: remaining.length > query.limit ? query.nextCursor([last.time, last.item.id]) : null,
        ...(query.include.has('total') ? { total: rows.length } : {}),
      });
      return true;
    }

    if (route === 'denied') {
      let entries;
      try { entries = readDenied(zylosDir); }
      catch (error) { log(`[sandbox] denied_unreadable: ${error.message}`); fail(res, 503, 'denied_unreadable'); return true; }
      const items = await Promise.all(entries.map(async entry => {
        if (entry.action !== 'c4.control' || deniedGrant(entry)?.field !== 'control.hostedTargets' ||
            !entry.source.startsWith('component:')) return entry;
        const currentHost = await currentNoticeHost(entry, entry.source.slice('component:'.length));
        return { ...entry, currentHost };
      }));
      sendJson(res, 200, { items, count: entries.length });
      return true;
    }

    if (route === 'reload') {
      const input = await body(req, res, { allowEmpty: true });
      if (!input) return true;
      const keys = Object.keys(input);
      if (keys.some(key => key !== 'source')) { sendJson(res, 400, { error: 'invalid_request' }); return true; }
      let source = null;
      if (input.source !== undefined && input.source !== null) {
        const registry = components(res);
        if (!registry) return true;
        const name = typeof input.source === 'string' && input.source.startsWith('component:') ? input.source.slice(10) : null;
        if (!name || !validIdentifier(name) || !Object.hasOwn(registry, name)) { sendJson(res, 400, { error: 'invalid_request' }); return true; }
        source = input.source;
      }
      const reloaded = await reloadGateway(source);
      if (reloaded.ok) sendJson(res, 200, { ok: true });
      else if (reloaded.gateway?.status === 409 && reloaded.gateway.error === 'UPGRADE_IN_PROGRESS') fail(res, 409, 'UPGRADE_IN_PROGRESS');
      else sendJson(res, 503, { error: { code: 'GATEWAY_RELOAD_FAILED', message: RELOAD_MESSAGE[reloaded.reason], reason: reloaded.reason,
        ...(reloaded.gateway ? { gateway: reloaded.gateway } : {}) } });
      return true;
    }

    if (route === 'gateway-restart') {
      let restarted;
      try { restarted = await gateway.restart(); }
      catch (error) { log(`[sandbox] gateway restart failed: ${error.message}`); fail(res, 502, 'restart_failed'); return true; }
      if (restarted.ok) sendJson(res, 200, { ok: true, ready: true });
      else sendJson(res, 503, { error: { code: 'gateway_not_ready', message: 'The sandbox gateway restarted but its admin socket is not answering yet.' } });
      return true;
    }

    const registry = components(res);
    if (!registry) return true;

    if (route === 'list') {
      const items = Object.keys(registry).filter(validIdentifier).sort().map(name => {
        let profile = null, unreadable = false;
        try { profile = readProfile(zylosDir, name); } catch { unreadable = true; }
        if (unreadable) return { name, enabled: null, state: 'unknown', lastError: null };
        const state = isolation(name, profile);
        return { name, enabled: profile?.enabled ?? false, state: state.state, lastError: state.lastError };
      });
      sendJson(res, 200, { items });
      return true;
    }

    if (route === 'grant') {
      return serialize(async () => {
        let entries;
        try { entries = readDenied(zylosDir); }
        catch (error) { log(`[sandbox] denied_unreadable: ${error.message}`); fail(res, 503, 'denied_unreadable'); return true; }
        const lookup = lookupDeniedGrant(entries, param, registry);
        if (lookup.error) {
          sendJson(res, lookup.status, { error: { code: lookup.error, message: lookup.message } });
          return true;
        }
        const { entry, name, grant: { field, value } } = lookup;
        const grant = { field, value };
        if (grant.field === 'control.hostedTargets' && !await currentNoticeHost(entry, name)) {
          fail(res, 409, 'hosted_target_unavailable');
          return true;
        }
        if (grant.field === 'autoUpgrade') {
          const input = await body(req, res, { allowEmpty: true });
          if (!input) return true;
          if (input.acknowledged !== true) {
            fail(res, 400, 'auto_upgrade_ack_required');
            return true;
          }
        }
        const saved = savedProfile(res, name);
        if (!saved) return true;
        if (!saved.profile) { sendJson(res, 409, { error: { code: 'no_profile', message: 'This component has no sandbox profile.' } }); return true; }
        const profile = await checkedProfile(res, withGrant(saved.profile, grant), name);
        if (!profile) return true;
        await saveAndReload(res, name, saved.profile, profile, { granted: { id: entry.id, ...grant } });
        return true;
      });
    }

    const name = registered(res, registry, param);
    if (!name) return true;

    if (route === 'detail') {
      const saved = savedProfile(res, name);
      if (!saved) return true;
      const sandbox = (await frontmatter(name, registry[name]))?.sandbox;
      const switchPreview = saved.profile?.enabled ? null : await previewSwitch?.(name);
      const warning = switchPreview?.eligible ? await readProxyWarning() : null;
      const requested = requestedGrants(sandbox, name);
      const inferQuota = inferQuotaStatus(saved.profile?.dashboardApi ?? [], requested.dashboardApi);
      // A quota request is reported in inferQuota and approved on the infer.use grant, never through the preview.
      requested.dashboardApi = requested.dashboardApi.map(({ requestedQuota, ...grant }) => grant);
      sendJson(res, 200, {
        name,
        switch: warning ? { ...switchPreview, proxyWarning: warning } : switchPreview ?? null,
        operation: componentOperations ? (await componentOperations()).read(zylosDir, name) : null,
        profile: saved.profile,
        preview: { profile: defaultProfile(name), requested },
        inferQuota,
        isolation: isolation(name, saved.profile),
        hostDefaults: await hostDefaults(name, saved.profile),
        paths: { root: zylosDir, home }, lastUsedAt: lastUsed(zylosDir, name),
      });
      return true;
    }

    if (route === 'save') {
      const input = await body(req, res);
      if (!input) return true;
      return serialize(async () => {
        const saved = savedProfile(res, name);
        if (!saved) return true;
        const profile = await checkedProfile(res, input, name);
        if (!profile) return true;
        if (profile.enabled && !saved.profile?.enabled) {
          fail(res, 409, 'sandbox_switch_required');
          return true;
        }
        await saveAndReload(res, name, saved.profile, profile);
        return true;
      });
    }

    if (route === 'switch') {
      const input = await body(req, res);
      if (!input) return true;
      const { items, decline = [], tasksDigest } = input;
      const ids = value => Array.isArray(value) && value.every(id => typeof id === 'string');
      if (Object.keys(input).some(key => !['items', 'decline', 'tasksDigest'].includes(key)) || !ids(items) || !ids(decline)) {
        sendJson(res, 400, { error: 'invalid_request' });
        return true;
      }
      const saved = savedProfile(res, name);
      if (!saved) return true;
      if (saved.profile?.enabled) {
        fail(res, 409, 'already_sandboxed');
        return true;
      }
      let preview;
      try { preview = await previewSwitch(name, decline); }
      catch (error) {
        if (error.code !== 'invalid_decline') throw error;
        fail(res, 400, 'unknown_item');
        return true;
      }
      if (!preview) {
        fail(res, 409, 'already_sandboxed');
        return true;
      }
      if (!preview.eligible) {
        fail(res, 409, 'switch_not_eligible', { reason: preview.reason });
        return true;
      }
      const accepted = new Set(items);
      const expected = new Set(preview.items.map(item => item.id));
      if (accepted.size !== expected.size || [...accepted].some(id => !expected.has(id))) {
        fail(res, 409, 'switch_items_changed');
        return true;
      }
      if (typeof tasksDigest !== 'string' || tasksDigest !== preview.tasksDigest) {
        fail(res, 409, 'switch_tasks_changed');
        return true;
      }
      const operations = await componentOperations();
      const opId = 'switch-' + randomUUID();
      try {
        operations.begin(zylosDir, name, {
          kind: 'switch', opId, initiator: 'dashboard', phase: 'pending',
          request: { approval: preview.approvalDigest, decline },
        });
      } catch (error) {
        if (failAdmission(res, error)) return true;
        throw error;
      }
      const respondAccepted = () => {
        const operation = operations.read(zylosDir, name);
        sendJson(res, 202, { ok: true, operation: operation?.opId === opId ? operation : null });
      };
      const deadline = performance.now() + switchClaimTimeoutMs;
      let launched = false;
      try {
        await launchSwitchWorker(name, opId, AbortSignal.timeout(switchClaimTimeoutMs));
        launched = true;
      } catch {
        log('[sandbox] switch worker could not start for ' + name);
      }
      if (launched) {
        do {
          const operation = operations.readRecord(zylosDir, name);
          if (operation?.opId !== opId || operation.phase !== 'pending') {
            respondAccepted();
            return true;
          }
          const remaining = deadline - performance.now();
          if (remaining <= 0) break;
          await sleep(Math.min(remaining, 250));
        } while (performance.now() < deadline);
      }
      if (operations.expire(zylosDir, name, opId)) fail(res, 502, 'switch_start_failed');
      else respondAccepted();
      return true;
    }

    return serialize(async () => {
      // restart
      try { await withAdmission(name); }
      catch (error) {
        if (failAdmission(res, error)) return true;
        throw error;
      }
      const service = (await frontmatter(name, registry[name]))?.lifecycle?.service?.name;
      if (typeof service !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(service)) {
        sendJson(res, 409, { error: { code: 'no_service', message: 'This component has no service to restart.' } });
        return true;
      }
      try {
        await withAdmission(name);
        await restartService(service);
      }
      catch (error) {
        if (failAdmission(res, error)) return true;
        log(`[sandbox] restart_failed ${service}: ${error.message}`); fail(res, 502, 'restart_failed'); return true; }
      const saved = savedProfile(res, name);
      if (!saved) return true;
      if (!saved.profile?.enabled) {
        try { await stopGatewayIfIdle(); }
        catch { log('[sandbox] could not reclaim the idle sandbox gateway'); }
      }
      sendJson(res, 200, { ok: true, service, isolation: isolation(name, saved.profile) });
      return true;
    });
  };
}
import { lastUsed } from '../host-audit.js';
