import { CREDENTIAL_ID as ID, CREDENTIAL_ROUTES, normalizePath } from '../../public/js/wb/dashboard-routes.js';
import { hasPermission, scopeRefusal } from './api-key-scope.js';
import { isSameOriginRequest } from './request-origin.js';
import { readJsonBody, sendJson } from './http.js';
import { isoTimestamp } from './wire-time.js';
import { listErrorBody, listFailure } from './list-query.js';

/*
 * Engine credential routes. Nothing a caller submits as a secret, and nothing the credential module says in free text,
 * reaches a response or a log: every response is rebuilt leaf by leaf from the fields named below, errors carry only a
 * known code with fixed wording, and a last check withholds any response that still contains this request's secret.
 */

export const CREDENTIAL_BODY_LIMIT = 16384;
const KINDS = new Set(['api-key', 'setup-token', 'auth-token', 'login']);
const BASE_URL_POLICIES = new Set(['none', 'optional', 'required']);
const INPUTS = new Set(['secret', 'login']);
const HEALTH_STATES = new Set(['ok', 'rate_limited', 'auth_failed', 'unknown']);
const LOGIN_ID = /^[a-f0-9]{32}$/;
const PENDING_LOGIN_STATES = new Set(['waiting', 'verifying']);
const LOGIN_STATES = new Set([...PENDING_LOGIN_STATES, 'succeeded', 'failed', 'cancelled', 'expired']);
const BASE_HOST = /^https?:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?$|^https?:\/\/\[[0-9A-Fa-f:.]+\](?::\d{1,5})?$/;

// Error codes a caller may see, with the wording shown for each. Anything else is CREDENTIAL_ERROR.
const ERRORS = Object.freeze({
  INVALID_ARGUMENT: [400, 'The request is missing a field or has one that is not accepted'],
  INVALID_JSON: [400, 'The request body is not valid JSON'],
  PAYLOAD_TOO_LARGE: [413, 'The request body is too large'],
  CREDENTIAL_NOT_FOUND: [404, 'The credential does not exist'],
  CREDENTIAL_NAME_TAKEN: [409, 'Another credential of this engine already has this name'],
  CREDENTIAL_VERIFY_FAILED: [422, 'The engine rejected this credential'],
  CREDENTIAL_VERIFY_UNCERTAIN: [503, 'The credential could not be checked right now; nothing was saved'],
  CREDENTIAL_RUNTIME_MISMATCH: [409, 'The credential belongs to a different engine'],
  CONFIRMATION_REQUIRED: [409, 'Confirm the session groups that will restart'],
  IN_USE: [409, 'The credential is still in use'],
  CREDENTIAL_OVERRIDDEN: [409, "The engine's own settings override this credential, so it would not take effect; nothing was changed"],
  // Core also answers this for any failure it does not name, so the change may or may not have been made.
  CREDENTIAL_UNAVAILABLE: [503, 'Credential storage or running sessions could not be read; reload to see what changed'],
  LOGIN_FAILED: [422, 'Subscription sign-in failed'],
  LOGIN_EXPIRED: [410, 'The sign-in session expired'],
  LOGIN_NOT_FOUND: [404, 'The sign-in session does not exist'],
  CREDENTIAL_ERROR: [500, 'The credential operation failed'],
});
const NOT_FOUND = [404, 'Not found'];

const knownError = code => typeof code === 'string' && Object.hasOwn(ERRORS, code) ? code : 'CREDENTIAL_ERROR';

/** The error body for a code: an unknown code becomes CREDENTIAL_ERROR, and the wording is always ours. */
export function credentialError(code, extra = {}) {
  const known = knownError(code);
  return { status: ERRORS[known][0], body: { ok: false, error: { code: known, message: ERRORS[known][1], ...extra } } };
}

const str = (value, max = 256) => typeof value === 'string' && value.length <= max ? value : null;
const id = value => typeof value === 'string' && ID.test(value) ? value : null;
const bool = value => typeof value === 'boolean' ? value : null;
const baseHost = value => typeof value === 'string' && value.length <= 300 && BASE_HOST.test(value) ? value : null;

function projectKinds(kinds) {
  return (Array.isArray(kinds) ? kinds : []).flatMap(item => KINDS.has(item?.kind) ? [{
    kind: item.kind,
    baseUrl: BASE_URL_POLICIES.has(item.baseUrl) ? item.baseUrl : null,
    input: INPUTS.has(item.input) ? item.input : null,
  }] : []);
}

/** Engines are keyed by the supported engine list, never by keys the module returned. */
export function projectEngines(engines, runtimes) {
  return Object.fromEntries(runtimes.filter(runtime => engines && Object.hasOwn(engines, runtime))
    .map(runtime => [runtime, { kinds: projectKinds(engines[runtime]?.kinds) }]));
}

// Core sends the end of a rate limit as an ISO time; anything that is not a time is dropped.
const isoTime = value => {
  const at = typeof value === 'string' && value.length <= 40 ? Date.parse(value) : NaN;
  return Number.isFinite(at) ? new Date(at).toISOString() : null;
};

function projectHealth(health) {
  if (!health || typeof health !== 'object') return null;
  return { state: HEALTH_STATES.has(health.state) ? health.state : 'unknown', until: isoTime(health.until) };
}

const percent = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100 ? value : null;
const epochSeconds = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
// A window with any value out of shape is dropped whole, as Core drops it.
function projectWindow(window) {
  if (!window || typeof window !== 'object') return null;
  const usedPercent = percent(window.usedPercent);
  const resetsAt = window.resetsAt == null ? null : epochSeconds(window.resetsAt);
  return usedPercent === null || (window.resetsAt != null && resetsAt === null) ? null : { usedPercent, resetsAt };
}

/**
 * A credential's quota in the shape the quota PR's listCredentials gives (numbers and times only); every value is
 * checked and any other field is dropped. A sample without a time is not a quota.
 */
export function projectQuota(quota) {
  if (!quota || typeof quota !== 'object' || !Number.isSafeInteger(quota.recordedAt) || quota.recordedAt < 0) return null;
  const projected = { recordedAt: quota.recordedAt, live: bool(quota.live), fiveHour: projectWindow(quota.fiveHour),
    sevenDay: projectWindow(quota.sevenDay) };
  if (Array.isArray(quota.pools)) {
    projected.pools = quota.pools.flatMap(pool => pool && typeof pool === 'object' && str(pool.id, 64) ? [{
      id: pool.id, label: str(pool.label, 64), fiveHour: projectWindow(pool.fiveHour), sevenDay: projectWindow(pool.sevenDay),
    }] : []);
  }
  return projected;
}

/** One list entry, from the public metadata the module names; an entry of an unsupported engine is dropped. */
export function projectCredential(item, runtimes) {
  if (!item || typeof item !== 'object' || !id(item.id) || !runtimes.includes(item.runtime)) return null;
  const count = item.users?.count;
  return {
    id: item.id, runtime: item.runtime, name: str(item.name, 64), kind: KINDS.has(item.kind) ? item.kind : null,
    baseHost: baseHost(item.baseHost), last4: typeof item.last4 === 'string' && item.last4.length === 4 ? item.last4 : null,
    builtin: bool(item.builtin), isDefault: bool(item.isDefault), health: projectHealth(item.health),
    quota: projectQuota(item.quota),
    users: { count: Number.isSafeInteger(count) && count >= 0 ? count : null },
  };
}

const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
/** The list order: by engine, the engine's own login first, then by name; runtime and id together are unique. */
export function credentialOrder(a, b) {
  return compare(a.runtime, b.runtime) || compare(b.builtin === true, a.builtin === true) ||
    compare(a.name ?? '', b.name ?? '') || compare(a.id, b.id);
}

function projectGroups(groups, displayName) {
  return (Array.isArray(groups) ? groups : []).flatMap(group => {
    const sessionGroup = typeof group === 'string' ? group : group?.sessionGroup;
    if (!str(sessionGroup, 512)) return [];
    return [{ sessionGroup, runId: str(group?.runId, 128), displayName: str(displayName(sessionGroup), 256) }];
  });
}

// Core reports an observation it could not finish as an unknown entry without a group; that becomes incomplete.
function projectRestart(restart, displayName) {
  if (!restart || typeof restart !== 'object') return null;
  const unknown = projectGroups(restart.unknown, displayName);
  return { accepted: projectGroups(restart.accepted, displayName), notRestarted: projectGroups(restart.not_restarted, displayName),
    unknown, incomplete: Array.isArray(restart.unknown) && restart.unknown.length > unknown.length };
}

const AFFECTED_STATUS = new Set(['restart_needed', 'starting', 'unknown']);
// The groups a change would restart, each with its state from Core's full list: an unknown one only may restart.
function projectAffected(error, displayName) {
  const states = new Map((Array.isArray(error.groups) ? error.groups : [])
    .filter(group => str(group?.sessionGroup, 512)).map(group => [group.sessionGroup, group.status]));
  return projectGroups(error.affected, displayName).map(group => ({ ...group,
    status: AFFECTED_STATUS.has(states.get(group.sessionGroup)) ? states.get(group.sessionGroup) : 'unknown' }));
}

// Core reports every failed check as CREDENTIAL_VERIFY_FAILED. The adapter marks a check it could not finish as
// uncertain; a check that threw (network, timeout, an error) carries only its reason. Nothing is saved either way.
const UNCHECKED = new Set(['network', 'timeout', 'verify_error']);

/** A refused write keeps only the lists the caller needs to decide what to do next. */
function projectFailure(error, displayName) {
  const code = error?.code === 'CREDENTIAL_VERIFY_FAILED' && (error.uncertain === true || UNCHECKED.has(error.reason))
    ? 'CREDENTIAL_VERIFY_UNCERTAIN' : error?.code;
  const extra = {};
  if (code === 'CONFIRMATION_REQUIRED') extra.affected = projectAffected(error, displayName);
  if (code === 'IN_USE') {
    extra.references = projectGroups(error.references, displayName).map(({ sessionGroup, displayName: name }) => ({ sessionGroup, displayName: name }));
    extra.isDefault = bool(error.isDefault);
  }
  const host = baseHost(error?.baseHost);
  if (host) extra.baseHost = host;
  return credentialError(code, extra);
}

function strings(value, out = []) {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) value.forEach(item => strings(item, out));
  else if (value && typeof value === 'object') Object.values(value).forEach(item => strings(item, out));
  return out;
}

/**
 * The last check, on projected values before serialization: a response holding this request's secret, as sent or
 * trimmed, is replaced as a whole. The projections above are the defence; this only catches a projection mistake.
 */
export function withholdSubmitted(response, submitted) {
  const needles = [...new Set(submitted.flatMap(value => typeof value === 'string' && value.trim() ? [value, value.trim()] : []))];
  if (!needles.length || !strings(response.body).some(text => needles.some(needle => text.includes(needle)))) return response;
  console.error('[credentials] response withheld');
  return credentialError('CREDENTIAL_ERROR');
}

function only(body, keys, required = []) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  return Object.keys(body).every(key => keys.includes(key)) && required.every(key => Object.hasOwn(body, key));
}

const optionalString = (body, key) => !Object.hasOwn(body, key) || (typeof body[key] === 'string' && body[key].length > 0);
const optionalBoolean = (body, key) => !Object.hasOwn(body, key) || typeof body[key] === 'boolean';

function matchRoute(method, pathname) {
  if (CREDENTIAL_ROUTES.list.test(pathname)) return method === 'GET' || method === 'HEAD' ? { name: 'list' } : method === 'POST' ? { name: 'add' } : null;
  if (CREDENTIAL_ROUTES.defaults.test(pathname)) return method === 'PUT' ? { name: 'setDefault' } : null;
  const item = CREDENTIAL_ROUTES.item.exec(pathname);
  if (item) return method === 'PUT' ? { name: 'replace', id: item[1] } : method === 'DELETE' ? { name: 'remove', id: item[1] } : null;
  if (CREDENTIAL_ROUTES.logins.test(pathname) && method === 'POST') return { name: 'startLogin' };
  const login = CREDENTIAL_ROUTES.login.exec(pathname);
  if (login && method === 'GET') return { name: 'loginStatus', id: login[1] };
  if (login && method === 'DELETE') return { name: 'cancelLogin', id: login[1] };
  const code = CREDENTIAL_ROUTES.code.exec(pathname);
  if (code && method === 'POST') return { name: 'submitLoginCode', id: code[1] };
  return null;
}

/** Whether a path belongs to the credential handler. */
export function isCredentialPath(pathname) {
  pathname = normalizePath(pathname);
  return Object.values(CREDENTIAL_ROUTES).some(pattern => pattern.test(pathname));
}

async function call(fn, args) {
  if (typeof fn !== 'function') return { ok: false, error: { code: 'CREDENTIAL_ERROR' } };
  return fn(args);
}

/**
 * Handle one credential request. `credentials` is the Core credential module, or a function that loads it (the module
 * is only loaded once a request needs it); `runtimes` is the supported engine list and `displayNames()` returns, once
 * per request, a lookup from session group to display name or null.
 */
export async function handleCredentialRoutes(req, res, url, { auth, credentials, runtimes, logins, displayNames = () => () => null }) {
  const pathname = normalizePath(url.pathname);
  if (!isCredentialPath(pathname)) return false;
  const context = auth.resolveAuthContext(req);
  if (!context) { sendJson(res, 401, { error: 'authentication_required' }); return true; }
  const route = matchRoute(req.method, pathname);
  if (!route) { sendJson(res, NOT_FOUND[0], { ok: false, error: { code: 'not_found', message: NOT_FOUND[1] } }); return true; }
  const permission = route.name === 'list' ? 'instance.read' : 'instance.settings';
  if (!hasPermission(context.scope, permission) && !(permission === 'instance.read' && context.scope === 'read')) {
    sendJson(res, 403, scopeRefusal(context.scope, permission)); return true;
  }
  // The list takes no parameters; a parameter is refused rather than ignored (list API standard rule 2.5).
  const param = route.name === 'list' ? [...url.searchParams.keys()][0] : undefined;
  if (param !== undefined) {
    sendJson(res, 400, listErrorBody(listFailure(400, 'invalid_parameter', 'The credential list takes no parameters', param)));
    return true;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD' && context.kind === 'cookie' && !isSameOriginRequest(req)) {
    sendJson(res, 403, { error: 'same_origin_required' }); return true;
  }
  let body = {};
  if (req.method === 'POST' || req.method === 'PUT') {
    try { body = await readJsonBody(req, CREDENTIAL_BODY_LIMIT); }
    catch (error) {
      const response = credentialError(error.status === 413 ? 'PAYLOAD_TOO_LARGE' : 'INVALID_JSON');
      sendJson(res, response.status, response.body); return true;
    }
  }
  const submitted = route.name === 'submitLoginCode' ? [body?.code] : [body?.secret];
  let response;
  try {
    const module = typeof credentials === 'function' ? await credentials() : credentials;
    const lookup = displayNames();
    const displayName = key => typeof lookup === 'function' ? lookup(key) : null;
    response = await run(route, body, { credentials: module, runtimes, displayName, logins });
  } catch {
    response = credentialError('CREDENTIAL_ERROR');
  }
  if (!response.body.ok && response.body.error) console.error(`[credentials] ${route.name} code=${response.body.error.code}`);
  response = withholdSubmitted(response, submitted);
  sendJson(res, response.status, response.body);
  return true;
}

function projectLoginTime(data) {
  const expiresAt = Number.isSafeInteger(data.expiresAt) && data.expiresAt > 0 ? isoTimestamp(data.expiresAt) : null;
  if (!expiresAt || typeof data.needsCode !== 'boolean') throw new Error();
  return { expiresAt, needsCode: data.needsCode };
}

function projectLoginLink({ url, userCode }) {
  if (typeof url !== 'string' || !url.startsWith('https://') ||
      (userCode !== undefined && str(userCode, 16) === null)) throw new Error();
  return { url, ...(userCode !== undefined && { userCode }) };
}

async function cancelLoginQuietly(cancelLogin, loginId) {
  let code;
  try {
    const result = await call(cancelLogin, { loginId });
    if (result?.ok === true) return;
    code = knownError(result?.error?.code);
  } catch {
    code = 'CREDENTIAL_ERROR';
  }
  console.error(`[credentials] cancelLogin code=${code}`);
}

function finishLoginWrite(result) {
  return result?.ok === true ? { status: 200, body: { ok: true } } : credentialError(result?.error?.code);
}

export function createDashboardLoginTracker(loadCredentials) {
  const ids = new Set();
  let closing = false;
  return {
    add(loginId) {
      if (closing) return false;
      // Core's exit hook cleans up any older sessions that fall out of this bounded history.
      if (ids.size >= 1024) ids.delete(ids.values().next().value);
      ids.add(loginId);
      return true;
    },
    delete(loginId) { ids.delete(loginId); },
    async close(deadline) {
      closing = true;
      if (!ids.size) return;
      let credentials;
      try { credentials = await loadCredentials(); }
      catch {
        console.error('[credentials] cancelLogin code=CREDENTIAL_ERROR');
        return;
      }
      for (const loginId of ids) {
        if (performance.now() >= deadline) break;
        ids.delete(loginId);
        await cancelLoginQuietly(credentials?.cancelLogin, loginId);
      }
    },
  };
}

async function run(route, body, { credentials, runtimes, displayName, logins }) {
  const invalid = () => credentialError('INVALID_ARGUMENT');
  const outcome = async (fn, args, project) => {
    const result = await call(fn, args);
    if (!result || result.ok !== true) return projectFailure(result?.error, displayName);
    return { status: 200, body: { ok: true, ...project(result.data ?? {}) } };
  };
  switch (route.name) {
    case 'list': {
      const [engines, list] = await Promise.all([call(credentials?.describeEngines), call(credentials?.listCredentials, {})]);
      if (engines?.ok !== true || list?.ok !== true) return projectFailure(engines?.ok !== true ? engines?.error : list?.error, displayName);
      const items = (Array.isArray(list.data) ? list.data : []).map(item => projectCredential(item, runtimes)).filter(Boolean)
        .sort(credentialOrder);
      // A list in the list API shape: every credential in one page, with the engines' credential types beside it.
      return { status: 200, body: { items, nextCursor: null, engines: projectEngines(engines.data, runtimes) } };
    }
    case 'add':
      if (!only(body, ['runtime', 'name', 'kind', 'secret', 'baseUrl'], ['runtime', 'name', 'kind']) ||
          !runtimes.includes(body.runtime) || !str(body.name, 64) || !body.name.trim() || !KINDS.has(body.kind) || body.kind === 'login' ||
          typeof body.secret !== 'string' || !body.secret.trim() || !optionalString(body, 'baseUrl')) return invalid();
      return outcome(credentials?.addCredential, { runtime: body.runtime, name: body.name, kind: body.kind, secret: body.secret,
        ...(Object.hasOwn(body, 'baseUrl') ? { baseUrl: body.baseUrl } : {}) }, data => ({ id: id(data.id) }));
    case 'replace':
      // Replacing changes only the key or token: the address stays, and a new address needs a new credential.
      if (!id(route.id) || !only(body, ['secret', 'confirmed'], ['secret']) || typeof body.secret !== 'string' ||
          !body.secret.trim() || !optionalBoolean(body, 'confirmed')) return invalid();
      return outcome(credentials?.replaceCredential, { id: route.id, ...body },
        data => ({ id: id(data.id), restart: projectRestart(data.restart, displayName) }));
    case 'remove':
      if (!id(route.id)) return invalid();
      return outcome(credentials?.removeCredential, { id: route.id }, () => ({}));
    case 'setDefault':
      if (!only(body, ['runtime', 'id', 'confirmed'], ['runtime', 'id']) || !runtimes.includes(body.runtime) || !id(body.id) ||
          !optionalBoolean(body, 'confirmed')) return invalid();
      return outcome(credentials?.setDefaultCredential, body, data => ({ restart: projectRestart(data.restart, displayName) }));
    case 'startLogin': {
      const replace = Object.hasOwn(body ?? {}, 'replaceId');
      if (!runtimes.includes(body?.runtime) || (replace
        ? !only(body, ['runtime', 'replaceId', 'confirmed'], ['runtime', 'replaceId']) ||
          !id(body.replaceId) || body.replaceId === 'builtin' || !optionalBoolean(body, 'confirmed')
        : !only(body, ['runtime', 'name'], ['runtime', 'name']) ||
          !str(body.name, 64) || !body.name.trim())) return invalid();
      const result = await call(credentials?.startLogin, body);
      if (result?.ok !== true) return result?.error?.code === 'CONFIRMATION_REQUIRED'
        ? credentialError('CONFIRMATION_REQUIRED', { affected: projectAffected(result.error, displayName) })
        : credentialError(result?.error?.code);
      const data = result.data;
      const loginId = data?.loginId;
      try {
        if (typeof loginId !== 'string' || !LOGIN_ID.test(loginId)) throw new Error();
        const projected = { loginId, ...projectLoginTime(data), ...projectLoginLink(data) };
        const { userCodeHint } = data;
        if (userCodeHint !== undefined) {
          const languages = ['en', 'zh'];
          if (!only(userCodeHint, languages, languages) ||
              str(userCodeHint.en) === null || str(userCodeHint.zh) === null) throw new Error();
          projected.userCodeHint = { en: userCodeHint.en, zh: userCodeHint.zh };
        }
        if (logins && !logins.add(loginId)) throw new Error();
        return { status: 200, body: { ok: true, ...projected } };
      } catch {
        if (typeof loginId === 'string' && loginId) await cancelLoginQuietly(credentials?.cancelLogin, loginId);
        return credentialError('CREDENTIAL_ERROR');
      }
    }
    case 'loginStatus': {
      if (!LOGIN_ID.test(route.id)) return invalid();
      const result = await call(credentials?.loginStatus, { loginId: route.id });
      if (result?.ok !== true) {
        if (result?.error?.code === 'LOGIN_NOT_FOUND') logins?.delete(route.id);
        return credentialError(result?.error?.code);
      }
      const data = result.data;
      if (!LOGIN_STATES.has(data?.state)) return credentialError('CREDENTIAL_ERROR');
      const pending = PENDING_LOGIN_STATES.has(data.state);
      if (!pending) logins?.delete(route.id);
      const projected = { state: data.state, ...projectLoginTime(data) };
      if (pending) Object.assign(projected, projectLoginLink(data));
      if (data.state === 'succeeded') {
        projected.credentialId = id(data.credentialId);
        if (!projected.credentialId) return credentialError('CREDENTIAL_ERROR');
        if (data.restart != null) projected.restart = projectRestart(data.restart, displayName);
      }
      if (data.state === 'failed') projected.error = { code: knownError(data.error?.code) };
      return { status: 200, body: { ok: true, ...projected } };
    }
    case 'cancelLogin': {
      if (!LOGIN_ID.test(route.id)) return invalid();
      const result = await call(credentials?.cancelLogin, { loginId: route.id });
      if (result?.ok === true || result?.error?.code === 'LOGIN_NOT_FOUND') logins?.delete(route.id);
      return finishLoginWrite(result);
    }
    case 'submitLoginCode':
      if (!LOGIN_ID.test(route.id) || !only(body, ['code'], ['code']) || !str(body.code, 4096) ||
        !body.code.trim() || /[\r\n]/.test(body.code)) return invalid();
      return finishLoginWrite(await call(credentials?.submitLoginCode, { loginId: route.id, code: body.code }));
    default:
      return credentialError('CREDENTIAL_ERROR');
  }
}
