import { CREDENTIAL_ID as ID, CREDENTIAL_ROUTES, normalizePath } from '../../public/js/wb/dashboard-routes.js';
import { hasPermission, scopeRefusal } from './api-key-scope.js';
import { isSameOriginRequest } from './request-origin.js';
import { readJsonBody, sendJson } from './http.js';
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
  GROUP_STARTING: [409, 'A session group using this credential is starting; try again shortly'],
  CREDENTIAL_ERROR: [500, 'The credential operation failed'],
});
const NOT_FOUND = [404, 'Not found'];

/** The error body for a code: an unknown code becomes CREDENTIAL_ERROR, and the wording is always ours. */
export function credentialError(code, extra = {}) {
  const known = typeof code === 'string' && Object.hasOwn(ERRORS, code) ? code : 'CREDENTIAL_ERROR';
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

// The health store keeps its cooldown in epoch seconds. Only a number passes here; the response's timestamp catalogue
// (wire-time.js) turns it into an ISO time like every public timestamp.
function projectHealth(health) {
  if (!health || typeof health !== 'object') return null;
  const until = (typeof health.until === 'number' && Number.isFinite(health.until)) ||
    (typeof health.until === 'string' && /^\d+(?:\.\d+)?$/.test(health.until)) ? health.until : null;
  return { state: HEALTH_STATES.has(health.state) ? health.state : 'unknown', until };
}

/** One list entry, from the public metadata the module names; an entry of an unsupported engine is dropped. */
export function projectCredential(item, runtimes) {
  if (!item || typeof item !== 'object' || !id(item.id) || !runtimes.includes(item.runtime)) return null;
  const count = item.users?.count;
  return {
    id: item.id, runtime: item.runtime, name: str(item.name, 64), kind: KINDS.has(item.kind) ? item.kind : null,
    baseHost: baseHost(item.baseHost), last4: typeof item.last4 === 'string' && item.last4.length === 4 ? item.last4 : null,
    builtin: bool(item.builtin), isDefault: bool(item.isDefault), health: projectHealth(item.health),
    // The quota shape arrives with its own PR; until then nothing passes.
    quota: null,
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

function projectRestart(restart, displayName) {
  if (!restart || typeof restart !== 'object') return null;
  return { accepted: projectGroups(restart.accepted, displayName), notRestarted: projectGroups(restart.notRestarted, displayName),
    unknown: projectGroups(restart.unknown, displayName) };
}

/** A refused write keeps only the lists the caller needs to decide what to do next. */
function projectFailure(error, displayName) {
  const code = error?.code;
  const extra = {};
  if (code === 'CONFIRMATION_REQUIRED') extra.affected = projectGroups(error.affected, displayName);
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
  return null;
}

/** Whether a path belongs to these routes at all (sign-in routes arrive with their own PR). */
export function isCredentialPath(pathname) {
  pathname = normalizePath(pathname);
  return CREDENTIAL_ROUTES.list.test(pathname) || CREDENTIAL_ROUTES.defaults.test(pathname) || CREDENTIAL_ROUTES.item.test(pathname);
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
export async function handleCredentialRoutes(req, res, url, { auth, credentials, runtimes, displayNames = () => () => null }) {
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
  if (route.name !== 'list' && context.kind === 'cookie' && !isSameOriginRequest(req)) {
    sendJson(res, 403, { error: 'same_origin_required' }); return true;
  }
  let body = {};
  if (route.name !== 'list' && route.name !== 'remove') {
    try { body = await readJsonBody(req, CREDENTIAL_BODY_LIMIT); }
    catch (error) {
      const response = credentialError(error.status === 413 ? 'PAYLOAD_TOO_LARGE' : 'INVALID_JSON');
      sendJson(res, response.status, response.body); return true;
    }
  }
  const submitted = [body?.secret];
  let response;
  try {
    const module = typeof credentials === 'function' ? await credentials() : credentials;
    const lookup = displayNames();
    const displayName = key => typeof lookup === 'function' ? lookup(key) : null;
    response = await run(route, body, { credentials: module, runtimes, displayName });
  } catch {
    response = credentialError('CREDENTIAL_ERROR');
  }
  if (!response.body.ok && response.body.error) console.error(`[credentials] ${route.name} code=${response.body.error.code}`);
  response = withholdSubmitted(response, submitted);
  sendJson(res, response.status, response.body);
  return true;
}

async function run(route, body, { credentials, runtimes, displayName }) {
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
    default:
      return credentialError('CREDENTIAL_ERROR');
  }
}
