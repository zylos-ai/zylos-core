import path from 'node:path';
import { NOTICE_LANGUAGES, resolveNoticeLanguage } from '../../../comm-bridge/scripts/notice-language.js';
import { loadCoreModule } from './core-modules.js';
import { readJsonBody, sendJson } from './http.js';
import { hasPermission, scopeRefusal } from './api-key-scope.js';
import { isSameOriginRequest } from './request-origin.js';

const { readConfigStrict } = await loadCoreModule('config-store.js');
const { updateConfigWithLock } = await loadCoreModule('config-lock.js');

const options = Object.entries(NOTICE_LANGUAGES).map(([code, label]) => ({ code, label }));

export async function handleInstanceNoticeLanguage(req, res, url, { auth, zylosDir }) {
  if (url.pathname !== '/api/settings/notice-language') return false;
  const context = auth.resolveAuthContext(req);
  if (!context) { sendJson(res, 401, { error: 'authentication_required' }); return true; }
  const writable = hasPermission(context.scope, 'instance.settings');
  const configFile = path.join(zylosDir, '.zylos/config.json');
  if (req.method === 'GET') {
    const current = readConfigStrict(configFile);
    if (current.state === 'error') sendJson(res, 503, { error: 'config_unreadable' });
    else sendJson(res, 200, { language: resolveNoticeLanguage(current.config?.language), options, writable });
    return true;
  }
  if (req.method !== 'PUT') { sendJson(res, 404, { error: 'not_found' }); return true; }
  if (!writable) { sendJson(res, 403, scopeRefusal(context.scope, 'instance.settings')); return true; }
  if (context.kind === 'cookie' && !isSameOriginRequest(req)) {
    sendJson(res, 403, { error: 'same_origin_required' });
    return true;
  }
  let body;
  try { body = await readJsonBody(req, 4096); }
  catch (error) { sendJson(res, error.status || 400, { error: 'invalid_notice_language' }); return true; }
  if (body?.language !== null && !resolveNoticeLanguage(body?.language)) {
    sendJson(res, 400, { error: 'invalid_notice_language' });
    return true;
  }
  const language = body.language;
  try {
    const update = language === null ? { unset: ['language'] } : { set: { language } };
    updateConfigWithLock({ configFile, lockFile: `${configFile}.lock`, update });
    sendJson(res, 200, { language, options, writable });
  } catch {
    sendJson(res, 503, { error: 'notice_language_save_failed' });
  }
  return true;
}
