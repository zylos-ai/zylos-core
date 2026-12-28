import { INFER_BODY_LIMIT } from '../../public/js/wb/dashboard-routes.js';
import { hasPermission } from './api-key-scope.js';
import { callProvider, ERRORS, PROVIDER_ERROR_CODES, ProviderError, providerInfo } from './capability-provider.js';
import { loadCoreModule } from './core-modules.js';
import { runtimeMessages } from './infer-runtime.js';
import { readJsonBody, sendJson } from './http.js';

const INFER_ERRORS = {
  ...ERRORS,
  insufficient_scope: [403, false],
  model_not_found: [404, false],
  output_not_json: [502, true],
};
const INFER_PROVIDER_ERRORS = [...PROVIDER_ERROR_CODES, 'provider_timeout', 'provider_unreachable',
  'provider_not_configured', 'profile_not_found', 'output_not_json'];
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_TIMEOUT_MS = 60_000;
const IMAGE_TYPES = ['image/jpeg', 'image/png'];
const unlimited = { acquire: () => ({ release() {} }) };

let warnedReservedProvider = false;

function externalEntries(entries, log = console.warn) {
  return entries.filter(({ component }) => {
    if (component !== 'core') return true;
    if (!warnedReservedProvider) {
      warnedReservedProvider = true;
      log('[infer] ignoring external provider with reserved ID core');
    }
    return false;
  });
}

async function externalModels(entry) {
  const { infer } = await providerInfo(entry);
  return infer.profiles.map(({ name, vision }) => ({ id: name, vision, efforts: [] }));
}

export async function discoverInfer(entries, runtimeInfer) {
  const externals = externalEntries(entries);
  const providers = await Promise.all([
    runtimeInfer?.discover() ?? {
      id: 'core', available: false, reason: 'no_runtime_available', runtimes: [], models: [],
    },
    ...externals.map(async entry => {
      const id = entry.component;
      try {
        const models = await externalModels(entry);
        return { id, available: models.length > 0, ...(models.length === 0 && { reason: 'no_models' }), models };
      } catch {
        return { id, available: false, reason: 'provider_unreachable' };
      }
    }),
  ]);
  const available = providers.some(provider => provider.available);
  const reason = externals.length ? providers[0].reason : 'provider_not_configured';
  return { available, ...(!available && { reason }), providers };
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
  if (body && Object.hasOwn(body, 'profile')) {
    throw new ProviderError('invalid_request', 'Use provider and model instead of profile');
  }
  const nonEmptyString = value => typeof value === 'string' && value.trim().length > 0;
  if (!nonEmptyString(body?.provider)) invalid('provider');
  if (!nonEmptyString(body.model)) invalid('model');
  const { provider, model, effort, system, messages, response_format, max_tokens, timeout_ms = DEFAULT_TIMEOUT_MS } = body;
  const slash = provider === 'core' ? model.indexOf('/') : -1;
  if (provider === 'core' && (slash < 1 || slash === model.length - 1)) invalid('Core model ID');
  if (effort !== undefined && !nonEmptyString(effort)) invalid('effort');
  if (!Number.isInteger(timeout_ms) || timeout_ms < 1 || timeout_ms > MAX_TIMEOUT_MS) invalid('timeout_ms');
  if (system !== undefined && typeof system !== 'string') invalid('system');
  if (response_format !== undefined && !['text', 'json'].includes(response_format)) invalid('response_format');
  if (max_tokens !== undefined && (!Number.isSafeInteger(max_tokens) || max_tokens < 1)) invalid('max_tokens');
  const hasImages = messages !== undefined && validateMessages(messages);
  return {
    provider, model, effort, slash, hasImages,
    fields: { system, messages, response_format, max_tokens, timeout_ms },
  };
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
    const { provider, model, effort, slash, fields, hasImages } = validate(body);
    let target;
    if (provider === 'core') {
      if (!runtimeInfer) throw new ProviderError('model_not_found');
      target = await runtimeInfer.resolve(model.slice(0, slash), model.slice(slash + 1));
    } else {
      const { providerEntries } = await loadCoreModule('provider-info.js');
      const entry = externalEntries(providerEntries(root).infer).find(({ component }) => component === provider);
      if (!entry) throw new ProviderError('model_not_found');
      const info = (await externalModels(entry)).find(({ id }) => id === model);
      if (!info) throw new ProviderError('model_not_found');
      target = { entry, model: info };
    }
    if (hasImages && !target.model.vision) invalid('image for this model');
    const { efforts } = target.model;
    if (efforts.length ? !efforts.includes(effort) : effort !== undefined) invalid('effort for this model');

    let messages;
    if (target.plan) {
      fields.model = target.rawModel;
      fields.effort = effort;
      messages = runtimeMessages(fields);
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
        body: JSON.stringify({ profile: model, ...fields, deadline_ms }),
        signal: disconnected.signal,
      }, response => response.json(), {
        timeoutMs: Math.max(0, deadline_ms - Date.now()),
        errorCodes: INFER_PROVIDER_ERRORS,
        errors: { ...INFER_ERRORS, profile_not_found: [404, false] },
      }).catch(error => {
        if (error instanceof ProviderError && error.code === 'profile_not_found') {
          throw new ProviderError('model_not_found');
        }
        throw error;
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
