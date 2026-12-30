import { createHash, randomBytes, randomInt } from 'node:crypto';
import { createApiKey, isUniqueConstraintError } from './api-key-routes.js';
import { normalizeApiKeyScope } from './api-key-scope.js';
import { logInternalError, readJsonBody, sendJson } from './http.js';
import { listErrorBody, listFailure } from './list-query.js';
import { isSameOriginRequest } from './request-origin.js';
import { projectApiTimestamps } from './wire-time.js';

const ROOT = '/api/device-pairing';
const REQUEST = /^\/api\/device-pairing\/requests\/([^/]+)(?:\/(approve|deny))?$/;
const LIFETIME_MS = 10 * 60 * 1000;
const PAIRING_LIMIT = 10;
const ALPHABET = 'BCDFGHJKLMNPQRSTVWXZ';

export function isPairingRequestPath(pathname) {
  return REQUEST.test(pathname);
}

function hashSecret(secret) {
  return createHash('sha256').update(secret).digest('hex');
}

function generateUserCode() {
  return Array.from({ length: 8 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
}

function displayCode(code) {
  return code.slice(0, 4) + '-' + code.slice(4);
}

function normalizeCode(encoded) {
  try { return decodeURIComponent(encoded).toUpperCase().replaceAll('-', ''); }
  catch { return null; }
}

function validateName(value, param) {
  if (typeof value !== 'string' || !value.trim() || [...value].length > 64) {
    throw listFailure(400, 'invalid_parameter', 'Expected a name of 1–64 characters', param);
  }
  return value;
}

function validatePermissions(permissions, requested) {
  const scope = Array.isArray(permissions) && permissions.length > 0 &&
    permissions.every(value => typeof value === 'string' && !value.includes(',')) &&
    normalizeApiKeyScope(permissions.join(','));
  if (!scope || scope === 'read' || scope === 'admin' ||
      (requested && scope.split(',').some(permission => !requested.includes(permission)))) {
    throw listFailure(400, 'invalid_parameter', 'Expected a nonempty list of valid permissions', 'permissions');
  }
  return scope;
}

function mintDeviceKey(store, deviceName, scope) {
  const slug = deviceName.toLowerCase().replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+/, '').slice(0, 52).replace(/-+$/, '') || 'device';
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const name = `device-${slug}-${randomBytes(2).toString('hex')}`;
    try { return createApiKey(store, name, scope); }
    catch (error) {
      if (!isUniqueConstraintError(error)) throw error;
    }
  }
  throw new Error('failed_to_save_key');
}

function pairingNotFound(res) {
  sendJson(res, 404, { error: 'pairing_not_found' });
}

function publicRequest(record) {
  return {
    userCode: displayCode(record.code),
    clientName: record.clientName,
    deviceName: record.deviceName,
    permissions: record.permissions,
    status: record.status,
    createdAt: new Date(record.createdAt).toISOString(),
    expiresAt: new Date(record.expiresAt).toISOString(),
  };
}

export function createDevicePairingRoutes({ auth, config, store, now = Date.now }) {
  const requests = new Map();
  const remoteChatAllowed = () => config.chat?.allowRemote === true;
  function expireRequests(at) {
    for (const [code, record] of requests) {
      if (record.expiresAt <= at) requests.delete(code);
    }
  }

  async function start(req, res) {
    if (!config.auth?.password) return sendJson(res, 401, { error: 'unauthorized' });
    if (!remoteChatAllowed()) return sendJson(res, 403, { error: 'remote_chat_disabled' });
    const body = await readJsonBody(req, 4096);
    const clientName = validateName(body?.clientName, 'clientName');
    const deviceName = validateName(body?.deviceName, 'deviceName');
    const permissions = validatePermissions(body?.permissions).split(',');
    const createdAt = now();
    expireRequests(createdAt);
    if (requests.size >= PAIRING_LIMIT) return sendJson(res, 429, { error: 'pairing_limit' });
    let code;
    do { code = generateUserCode(); } while (requests.has(code));
    const pairingSecret = 'zylos_dp_' + randomBytes(32).toString('hex');
    const expiresAt = createdAt + LIFETIME_MS;
    requests.set(code, {
      code, secretHash: hashSecret(pairingSecret), clientName, deviceName, permissions, createdAt, expiresAt, status: 'pending',
    });
    const userCode = displayCode(code);
    sendJson(res, 201, {
      ok: true, pairingSecret, userCode, verificationPath: `pair?code=${userCode}`,
      expiresAt: new Date(expiresAt).toISOString(), interval: 5,
    });
  }

  async function claim(req, res) {
    const { pairingSecret } = (await readJsonBody(req, 4096)) ?? {};
    expireRequests(now());
    if (typeof pairingSecret !== 'string' || !/^zylos_dp_[0-9a-f]{64}$/.test(pairingSecret)) {
      return pairingNotFound(res);
    }
    const secretHash = hashSecret(pairingSecret);
    const record = [...requests.values()].find(item => item.secretHash === secretHash);
    if (!record) return pairingNotFound(res);
    if (record.status === 'pending') return sendJson(res, 409, { error: 'pairing_pending' });
    if (record.status === 'denied') return sendJson(res, 403, { error: 'pairing_denied' });

    // Storage and removal are synchronous. A second claim cannot consume the same approval.
    let credentials;
    try { credentials = mintDeviceKey(store, record.deviceName, record.approvedScope); }
    catch { return sendJson(res, 500, { error: 'failed_to_save_key' }); }
    requests.delete(record.code);
    sendJson(res, 200, projectApiTimestamps('/api/keys', { ok: true, ...credentials }));
  }

  async function review(req, res, [, encodedCode, action]) {
    const context = auth.resolveAuthContext(req);
    if (!context) return sendJson(res, 401, { error: 'unauthorized' });
    if (context.kind !== 'cookie' || context.scope !== 'admin') {
      return sendJson(res, 403, { error: 'local_cookie_required' });
    }
    if (!isSameOriginRequest(req)) return sendJson(res, 403, { error: 'same_origin_required' });
    const body = action === 'approve' ? await readJsonBody(req, 4096) : null;
    expireRequests(now());
    const record = requests.get(normalizeCode(encodedCode));
    if (!record) return pairingNotFound(res);
    if (!action) return sendJson(res, 200, { ...publicRequest(record), remoteChatAllowed: remoteChatAllowed() });
    if (record.status !== 'pending') return sendJson(res, 409, { error: 'pairing_not_pending' });
    if (action === 'approve') record.approvedScope = validatePermissions(body?.permissions, record.permissions);
    record.status = action === 'approve' ? 'approved' : 'denied';
    sendJson(res, 200, { ok: true });
  }

  return async (req, res, url) => {
    const { pathname } = url;
    const request = REQUEST.exec(pathname);
    const isStart = pathname === ROOT && req.method === 'POST';
    const isClaim = pathname === ROOT + '/claim' && req.method === 'POST';
    const isReview = request && req.method === (request[2] ? 'POST' : 'GET');
    if (!isStart && !isClaim && !isReview) return false;
    try {
      if (isStart) await start(req, res);
      else if (isClaim) await claim(req, res);
      else await review(req, res, request);
    } catch (error) {
      if (error.code === 'invalid_parameter') sendJson(res, 400, listErrorBody(error));
      else if (error.status === 400 || error.status === 413) sendJson(res, error.status, { error: error.message });
      else {
        logInternalError(res, error);
        sendJson(res, 500, { error: 'internal_error' });
      }
    }
    return true;
  };
}
