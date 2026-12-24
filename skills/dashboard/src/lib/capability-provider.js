import { loadCoreModule } from './core-modules.js';

export const ERRORS = {
  provider_not_configured: [503, false], provider_unreachable: [502, true],
  provider_timeout: [504, true], invalid_request: [400, false],
  unsupported_format: [415, false], input_too_long: [413, false],
  rate_limited: [429, true], quota_exceeded: [429, false],
  provider_auth_failed: [502, false], provider_error: [502, true],
};
export class ProviderError extends Error {
  constructor(code, message = code) {
    super(message);
    this.code = code;
  }
}
export async function providerInfo(entry) {
  try { return await (await loadCoreModule('provider-info.js')).readProviderInfo(entry); }
  catch { throw new ProviderError('provider_unreachable'); }
}

export const PROVIDER_ERROR_CODES = ['invalid_request', 'unsupported_format', 'input_too_long',
  'rate_limited', 'quota_exceeded', 'provider_auth_failed', 'provider_error'];

export async function callProvider(entry, pathname, options, read, {
  timeoutMs = 120_000, errorCodes = PROVIDER_ERROR_CODES, errors = ERRORS,
} = {}) {
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
  let response;
  try {
    response = await fetch('http://' + entry.declaration.target + pathname, { ...options, signal, redirect: 'error' });
  } catch {
    throw new ProviderError(timeout.aborted ? 'provider_timeout' : 'provider_unreachable');
  }
  try {
    if (!response.ok) {
      const data = await response.json().catch(() => null);
      const error = data?.error;
      if (errorCodes.includes(error?.code) && typeof error.message === 'string' &&
          typeof error.recoverable === 'boolean' && response.status === errors[error.code][0]) {
        const failure = new ProviderError(error.code, error.message);
        if (error.code === 'rate_limited') failure.retryAfter = response.headers.get('retry-after');
        throw failure;
      }
      throw new ProviderError('provider_error', 'Provider returned HTTP ' + response.status);
    }
    return await read(response);
  } catch (error) {
    if (timeout.aborted) throw new ProviderError('provider_timeout');
    if (error instanceof ProviderError) throw error;
    throw new ProviderError('provider_error', 'Malformed provider response');
  }
}
