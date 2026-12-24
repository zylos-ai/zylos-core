import { INFER_BODY_LIMIT } from '../../public/js/wb/dashboard-routes.js';
import { hasPermission } from './api-key-scope.js';
import { callProvider, ERRORS, PROVIDER_ERROR_CODES, ProviderError, providerInfo } from './capability-provider.js';
import { loadCoreModule } from './core-modules.js';
import { runtimeMessages } from './infer-runtime.js';
import { readJsonBody, sendJson } from './http.js';

const INFER_ERRORS = {
  ...ERRORS,
  insufficient_scope: [403, false],
  profile_not_found: [404, false],
  output_not_json: [502, true],
};
const INFER_PROVIDER_ERRORS = [...PROVIDER_ERROR_CODES, 'provider_timeout', 'provider_unreachable',
  'provider_not_configured', 'profile_not_found', 'output_not_json'];
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_TIMEOUT_MS = 60_000;
const IMAGE_TYPES = ['image/jpeg', 'image/png'];
const unlimited = { acquire: () => ({ release() {} }) };

async function listProfiles(entries, runtimeInfer) {
  const builtin = await runtimeInfer?.profile();
  if (!builtin && !entries.length) throw new ProviderError('provider_not_configured');
  const lists = await Promise.allSettled(entries.map(async entry => (await providerInfo(entry)).infer.profiles));
  if (!builtin && lists.every(result => result.status === 'rejected')) throw new ProviderError('provider_unreachable');

  const seen = new Set(builtin ? [builtin.profile.name] : []);
  const profiles = lists.flatMap((result, index) => {
    if (result.status === 'rejected') return [];
    const entry = entries[index];
    return result.value.map(({ name, vision }) => {
      const profile = { name, vision, provider: entry.component };
      if (seen.has(name)) {
        Object.assign(profile, { available: false, reason: 'name_conflict' });
      }
      seen.add(name);
      return { entry, profile };
    });
  });
  if (builtin) profiles.unshift(builtin);
  return { profiles, incomplete: lists.some(result => result.status === 'rejected') };
}

export async function discoverInfer(entries, runtimeInfer) {
  try {
    const { profiles } = await listProfiles(entries, runtimeInfer);
    return { available: true, profiles: profiles.map(({ profile }) => profile) };
  } catch (error) {
    if (!(error instanceof ProviderError)) throw error;
    return { available: false, reason: error.code };
  }
}

function invalid(field) {
  throw new ProviderError('invalid_request', 'Invalid ' + field);
}

function validateMessages(messages) {
  if (!Array.isArray(messages)) invalid('messages');
  let hasImages = false;
  for (const message of messages) {
    if (typeof message?.role !== 'string' || !message.role.trim()) invalid('message role');
    if (typeof message.content === 'string') continue;
    if (!Array.isArray(message.content)) invalid('message content');
    for (const block of message.content) {
      if (block?.type === 'text' && typeof block.text === 'string') continue;
      if (block?.type !== 'image_base64' || !IMAGE_TYPES.includes(block.media_type) ||
          typeof block.data !== 'string' || !block.data.length) invalid('image or text block');
      hasImages = true;
    }
  }
  return hasImages;
}

function validate(body) {
  if (typeof body?.profile !== 'string' || !body.profile.trim()) invalid('profile');
  const { profile, system, messages, response_format, max_tokens, timeout_ms = DEFAULT_TIMEOUT_MS } = body;
  if (!Number.isInteger(timeout_ms) || timeout_ms < 1 || timeout_ms > MAX_TIMEOUT_MS) invalid('timeout_ms');
  if (system !== undefined && typeof system !== 'string') invalid('system');
  if (response_format !== undefined && !['text', 'json'].includes(response_format)) invalid('response_format');
  if (max_tokens !== undefined && (!Number.isSafeInteger(max_tokens) || max_tokens < 1)) invalid('max_tokens');
  const hasImages = messages !== undefined && validateMessages(messages);
  return { fields: { profile, system, messages, response_format, max_tokens, timeout_ms }, hasImages };
}

function success(result, wantsJson, latencyMs) {
  const usage = result?.usage;
  if (result?.ok !== true || typeof result.text !== 'string' || typeof result.backend !== 'string' ||
      ![usage?.input_tokens, usage?.output_tokens].every(value => Number.isSafeInteger(value) && value >= 0)) {
    throw new ProviderError('provider_error', 'Invalid inference response');
  }
  const data = { ok: true, text: result.text, backend: result.backend, latency_ms: latencyMs,
    usage: { input_tokens: usage.input_tokens, output_tokens: usage.output_tokens } };
  if (wantsJson) {
    try { data.json = JSON.parse(result.text); }
    catch { throw new ProviderError('output_not_json'); }
  }
  return data;
}

export async function handleInferRoutes(req, res, url, { auth, root, limiter = unlimited, runtimeInfer }) {
  if (req.method !== 'POST' || url.pathname !== '/api/capabilities/v1/infer') return false;

  const disconnected = new AbortController();
  const onClose = () => disconnected.abort();
  res.once('close', onClose);
  let lease, releaseSlot;
  try {
    const caller = auth.resolveAuthContext(req);
    if (!hasPermission(caller?.scope, 'infer.use')) throw new ProviderError('insufficient_scope');
    const body = await readJsonBody(req, INFER_BODY_LIMIT).catch(error => {
      throw new ProviderError(error.status === 413 ? 'input_too_long' : 'invalid_request');
    });
    const { fields, hasImages } = validate(body);
    const { providerEntries } = await loadCoreModule('provider-info.js');
    const { profiles, incomplete } = await listProfiles(providerEntries(root).infer, runtimeInfer);
    const target = profiles.find(({ profile }) => profile.name === fields.profile && profile.available !== false);
    if (!target) throw new ProviderError(incomplete ? 'provider_unreachable' : 'profile_not_found');
    if (hasImages && !target.profile.vision) invalid('image for this profile');

    let messages;
    if (target.plan) {
      if (body.model === undefined) throw new ProviderError('invalid_request', 'model is required for this runtime profile');
      const model = target.plan.models.find(({ id }) => id === body.model);
      if (!model) invalid('model for this runtime profile');
      if (model.efforts.length && body.effort === undefined) {
        throw new ProviderError('invalid_request', 'effort is required for this runtime model');
      }
      if (model.efforts.length ? !model.efforts.includes(body.effort) : body.effort !== undefined) {
        invalid('effort for this runtime model');
      }
      fields.model = model.id;
      fields.effort = model.efforts.find(value => value === body.effort);
      messages = runtimeMessages(fields);
    } else if (body.model !== undefined || body.effort !== undefined) {
      invalid('model or effort for this provider profile');
    }

    if (disconnected.signal.aborted || res.destroyed) return true;
    if (target.plan) releaseSlot = runtimeInfer.tryAcquire();
    lease = limiter.acquire(caller);
    const start = performance.now();
    const deadline_ms = Date.now() + fields.timeout_ms;
    const component = caller.component;
    // Use the same identifier grammar as the model call importer.
    const usageCaller = typeof component === 'string' && /^[A-Za-z0-9_.:-]+$/.test(component)
      ? `infer:${component}` : 'infer';
    const result = target.plan
      ? await runtimeInfer.run(target.plan, fields, messages, {
        signal: disconnected.signal, deadline: deadline_ms, caller: usageCaller,
      })
      : await callProvider(target.entry, '/v1/infer', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...fields, deadline_ms }),
        signal: disconnected.signal,
      }, response => response.json(), {
        timeoutMs: Math.max(0, deadline_ms - Date.now()),
        errorCodes: INFER_PROVIDER_ERRORS,
        errors: INFER_ERRORS,
      });
    sendJson(res, 200, success(result, fields.response_format === 'json', Math.round(performance.now() - start)));
  } catch (error) {
    if (disconnected.signal.aborted || res.destroyed) return true;
    const code = error instanceof ProviderError ? error.code : 'provider_error';
    const [status, recoverable] = INFER_ERRORS[code];
    if (code === 'rate_limited') res.setHeader('Retry-After', error.retryAfter || '1');
    sendJson(res, status, { ok: false, error: { code, message: error instanceof ProviderError ? error.message : code, recoverable } });
  } finally {
    res.off('close', onClose);
    try { lease?.release(); }
    finally { releaseSlot?.(); }
  }
  return true;
}
