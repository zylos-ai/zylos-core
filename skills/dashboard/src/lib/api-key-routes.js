import { generateApiKey, hashApiKey } from './auth.js';
import { apiKeyPayload, apiKeysPage } from './api-key-list.js';
import { normalizeApiKeyScope } from './api-key-scope.js';
import { logInternalError, readJsonBody, sendJson } from './http.js';
import { listErrorBody } from './list-query.js';

function normalizeApiKeyName(value) {
  return String(value || '').trim();
}

function validateApiKeyName(store, name) {
  if (!/^[\w.-]{1,64}$/.test(name)) return 'invalid_name';
  if (store.getApiKeyByName(name)) return 'duplicate_name';
  return null;
}

function decodeApiKeyName(encodedName) {
  try {
    const name = decodeURIComponent(encodedName);
    return /^[\w.-]{1,64}$/.test(name) ? name : null;
  } catch {
    return null;
  }
}

export function isUniqueConstraintError(err) {
  return err?.code === 'SQLITE_CONSTRAINT_UNIQUE' ||
    /UNIQUE constraint failed: api_keys\.name/.test(String(err?.message || ''));
}

export function createApiKey(store, name, scope) {
  const key = generateApiKey();
  store.insertApiKey({ name, keyHash: hashApiKey(key), scope });
  return { apiKey: key, key: apiKeyPayload(store.getApiKeyByName(name)) };
}

export function createApiKeyRoutes({ auth, store }) {
  // Only a local password session can create or change admin keys.
  function refusesAdminKeyChange(req) {
    return auth.resolveAuthContext(req, { touch: false })?.kind !== 'cookie';
  }

  async function handleApiKeys(req, res, url) {
    if (req.method === 'GET') {
      try {
        sendJson(res, 200, apiKeysPage(store, url.searchParams));
      } catch (error) {
        if (error.statusCode == null) logInternalError(res, error);
        sendJson(res, error.statusCode ?? 500, error.statusCode ? listErrorBody(error) : { error: 'internal_error' });
      }
      return;
    }
    if (req.method !== 'POST') {
      sendJson(res, 404, { error: 'not_found' });
      return;
    }
    let body;
    try {
      body = await readJsonBody(req, 4096);
    } catch (err) {
      sendJson(res, err.status || 400, { error: err.message });
      return;
    }
    const name = normalizeApiKeyName(body.name);
    const nameError = validateApiKeyName(store, name);
    if (nameError) {
      sendJson(res, 400, { error: nameError });
      return;
    }
    const scope = normalizeApiKeyScope(String(body.scope || 'read'));
    if (!scope) {
      sendJson(res, 400, { error: 'invalid_scope' });
      return;
    }
    if (scope === 'admin' && refusesAdminKeyChange(req)) {
      sendJson(res, 403, { error: 'local_cookie_required' });
      return;
    }
    try {
      const { apiKey, key } = createApiKey(store, name, scope);
      sendJson(res, 200, { ok: true, key, plaintext_key: apiKey });
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        sendJson(res, 409, { error: 'name_taken' });
        return;
      }
      process.stderr.write(`[api-keys] Failed to create API key: ${err.message}\n`);
      sendJson(res, 500, { error: 'failed_to_save_key' });
    }
  }

  async function handleApiKeyRotate(req, res, pathname) {
    if (req.method !== 'POST') {
      sendJson(res, 404, { error: 'not_found' });
      return;
    }
    const name = decodeApiKeyName(pathname.slice('/api/keys/'.length, -'/rotate'.length));
    if (!name) {
      sendJson(res, 400, { error: 'invalid_name' });
      return;
    }
    // Rotating returns a new plaintext key with the same scope, which for an admin key is a new admin key.
    if (store.getApiKeyByName(name)?.scope === 'admin' && refusesAdminKeyChange(req)) {
      sendJson(res, 403, { error: 'local_cookie_required' });
      return;
    }
    const key = generateApiKey();
    const rotated = store.rotateApiKey(name, hashApiKey(key));
    if (!rotated) {
      sendJson(res, 404, { error: 'unknown_key' });
      return;
    }
    sendJson(res, 200, {
      ok: true,
      key: apiKeyPayload(rotated),
      plaintext_key: key,
    });
  }

  async function handleApiKeyScope(req, res, pathname) {
    const name = decodeApiKeyName(pathname.slice('/api/keys/'.length));
    if (!name) {
      sendJson(res, 400, { error: 'invalid_name' });
      return;
    }
    let body;
    try {
      body = await readJsonBody(req, 4096);
    } catch (err) {
      sendJson(res, err.status || 400, { error: err.message });
      return;
    }
    const scope = normalizeApiKeyScope(body?.scope);
    if (!scope) {
      sendJson(res, 400, { error: 'invalid_scope' });
      return;
    }
    const existing = store.getApiKeyByName(name);
    if (!existing) {
      sendJson(res, 404, { error: 'unknown_key' });
      return;
    }
    if ((existing.scope === 'admin' || scope === 'admin') && refusesAdminKeyChange(req)) {
      sendJson(res, 403, { error: 'local_cookie_required' });
      return;
    }
    const updated = store.setApiKeyScope(name, scope);
    if (!updated) {
      sendJson(res, 404, { error: 'unknown_key' });
      return;
    }
    sendJson(res, 200, { ok: true, key: apiKeyPayload(updated) });
  }

  async function handleApiKeysPurge(req, res) {
    if (req.method !== 'POST') {
      sendJson(res, 404, { error: 'not_found' });
      return;
    }
    const purged = store.purgeRevokedApiKeys({ includeAdmin: !refusesAdminKeyChange(req) });
    sendJson(res, 200, { ok: true, purged });
  }

  async function handleApiKeyDelete(req, res, pathname, url) {
    if (req.method !== 'DELETE') {
      sendJson(res, 404, { error: 'not_found' });
      return;
    }
    const encodedName = pathname.slice('/api/keys/'.length);
    let name = '';
    try {
      name = decodeURIComponent(encodedName);
    } catch {
      sendJson(res, 400, { error: 'invalid_name' });
      return;
    }
    const options = { includeAdmin: !refusesAdminKeyChange(req) };
    if (url.searchParams.get('permanent') === '1') {
      const result = store.hardDeleteApiKey(name, options);
      if (result.adminProtected) {
        sendJson(res, 403, { error: 'local_cookie_required' });
        return;
      }
      if (result.deleted > 0) {
        sendJson(res, 200, { ok: true, deleted: result.deleted });
        return;
      }
      if (result.active) {
        if (!options.includeAdmin && store.getApiKeyByName(name)?.scope === 'admin') {
          sendJson(res, 403, { error: 'local_cookie_required' });
          return;
        }
        sendJson(res, 409, { error: 'must_revoke_first' });
        return;
      }
      sendJson(res, 404, { error: 'unknown_key' });
      return;
    }
    if (!options.includeAdmin && store.getApiKeyByName(name)?.scope === 'admin') {
      sendJson(res, 403, { error: 'local_cookie_required' });
      return;
    }
    const result = store.revokeApiKey(name);
    if (result.changes === 0) {
      sendJson(res, 404, { error: 'unknown_key' });
      return;
    }
    sendJson(res, 200, { ok: true });
  }

  return async (req, res, url) => {
    const { pathname } = url;
    if (pathname === '/api/keys') {
      await handleApiKeys(req, res, url);
      return true;
    }

    if (pathname === '/api/keys/purge-revoked' && req.method === 'POST') {
      await handleApiKeysPurge(req, res);
      return true;
    }

    if (/^\/api\/keys\/[^/]+\/rotate$/.test(pathname)) {
      await handleApiKeyRotate(req, res, pathname);
      return true;
    }

    if (pathname.startsWith('/api/keys/') && req.method === 'PATCH') {
      await handleApiKeyScope(req, res, pathname);
      return true;
    }

    if (pathname.startsWith('/api/keys/')) {
      await handleApiKeyDelete(req, res, pathname, url);
      return true;
    }

    return false;
  };
}
