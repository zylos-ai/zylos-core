import { hasPermission } from './api-key-scope.js';
import { sendJson, readJsonBody } from './http.js';
import { readUploadLimit } from '../../scripts/attachment-utils.js';
import { loadCoreModule } from './core-modules.js';

const PCM = 'audio/pcm;rate=16000';
export const ERRORS = {
  provider_not_configured: [503, false], provider_unreachable: [502, true],
  provider_timeout: [504, true], invalid_request: [400, false],
  unsupported_format: [415, false], input_too_long: [413, false],
  rate_limited: [429, true], quota_exceeded: [429, false],
  provider_auth_failed: [502, false], provider_error: [502, true],
};
export class SpeechError extends Error {
  constructor(code, message = code) {
    super(message);
    this.code = code;
  }
}
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const triState = value => [true, false, 'unknown'].includes(value) ? value : 'unknown';
export function validateOptions(value) {
  if (value !== undefined && (!object(value) || Object.values(value).some(entry => !object(entry)))) {
    throw new SpeechError('invalid_request', 'provider_options must contain objects keyed by provider');
  }
}
export function selectedOptions(options, component) {
  return options && Object.hasOwn(options, component) ? options[component] : undefined;
}
export function validateProvider(provider) {
  if (provider !== undefined && (typeof provider !== 'string' || provider.length === 0)) {
    throw new SpeechError('invalid_request', 'provider must be a non-empty string');
  }
}
export function selectProvider(entries, provider) {
  if (provider === undefined) {
    if (entries[0]) return entries[0];
    throw new SpeechError('provider_not_configured');
  }
  const entry = entries.find(entry => entry.component === provider);
  if (!entry) throw new SpeechError('provider_not_configured', 'Provider is not configured: ' + provider);
  return entry;
}
export function warnings(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some(w => !object(w) || typeof w.code !== 'string' ||
    (w.field !== undefined && typeof w.field !== 'string') || (w.message !== undefined && typeof w.message !== 'string'))) {
    throw new SpeechError('provider_error', 'Invalid provider warnings');
  }
  return value.map(({ code, field, message }) => ({ code, ...(field !== undefined && { field }), ...(message !== undefined && { message }) }));
}
function mergeWarnings(...lists) {
  return [...new Map(lists.flat().map(w => [JSON.stringify(w), w])).values()];
}
function unsupported(info, fields) {
  return Object.keys(fields).filter(field => fields[field] !== undefined && info[field] === false)
    .map(field => ({ code: 'unsupported_option', field }));
}

export async function providerInfo(entry) {
  try { return await (await loadCoreModule('provider-info.js')).readProviderInfo(entry); }
  catch { throw new SpeechError('provider_unreachable'); }
}

export function sttStreamInfo(info) {
  const native = info.stream === true;
  return { native, interim: native ? triState(info.interim) : false,
    endpointing: native ? info.endpointing ?? 'client' : 'client' };
}

async function describeProvider(entry, cap) {
  const provider = entry.component;
  try {
    const info = (await providerInfo(entry))[cap];
    const fields = cap === 'stt'
      ? { input_formats: [...new Set([...info.input_formats, PCM])], languages: info.languages,
        max_seconds: info.max_seconds, timestamps: triState(info.timestamps), stream: sttStreamInfo(info) }
      : { output_formats: info.output_formats, voices: info.voices, max_chars: info.max_chars,
        instructions: triState(info.instructions), stream: { native: info.stream_output === true } };
    return { available: true, provider, batch: true, ...fields };
  } catch {
    return { available: false, provider, reason: 'provider_unreachable' };
  }
}

async function discover(entries, scope) {
  const pairs = await Promise.all(['stt', 'tts'].filter(cap => hasPermission(scope, cap + '.use')).map(async cap => {
    const descriptions = await Promise.all(entries[cap].map(entry => describeProvider(entry, cap)));
    const defaultProvider = descriptions[0] ?? { available: false, reason: 'provider_not_configured' };
    const providers = descriptions.map((description, index) => ({ ...description, default: index === 0 }));
    return [cap, { ...defaultProvider, providers }];
  }));
  return Object.fromEntries(pairs);
}

async function readAudio(req, limit) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size <= limit) chunks.push(chunk);
  }
  if (size > limit) throw new SpeechError('input_too_long');
  if (!size) throw new SpeechError('invalid_request', 'Empty audio');
  return Buffer.concat(chunks);
}

export function pcmToWav(pcm) {
  if (pcm.length % 2) throw new SpeechError('invalid_request', 'PCM must contain complete 16-bit samples');
  const header = Buffer.alloc(44);
  header.write('RIFF'); header.writeUInt32LE(pcm.length + 36, 4);
  header.write('WAVEfmt ', 8); header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
  header.writeUInt32LE(16000, 24); header.writeUInt32LE(32000, 28);
  header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34);
  header.write('data', 36); header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

export async function callProvider(entry, pathname, options, read) {
  const timeout = AbortSignal.timeout(120_000);
  const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
  let response;
  try {
    response = await fetch('http://' + entry.declaration.target + pathname, { ...options, signal, redirect: 'error' });
  } catch {
    throw new SpeechError(timeout.aborted ? 'provider_timeout' : 'provider_unreachable');
  }
  try {
    if (!response.ok) {
      const data = await response.json().catch(() => null);
      const error = data?.error;
      const allowed = ['invalid_request', 'unsupported_format', 'input_too_long', 'rate_limited',
        'quota_exceeded', 'provider_auth_failed', 'provider_error'];
      if (allowed.includes(error?.code) && typeof error.message === 'string' &&
          typeof error.recoverable === 'boolean' && response.status === ERRORS[error.code][0]) {
        throw new SpeechError(error.code, error.message);
      }
      throw new SpeechError('provider_error', 'Provider returned HTTP ' + response.status);
    }
    return await read(response);
  } catch (error) {
    if (timeout.aborted) throw new SpeechError('provider_timeout');
    if (error instanceof SpeechError) throw error;
    throw new SpeechError('provider_error', 'Malformed provider response');
  }
}

function choose(entries, provider, res) {
  const entry = selectProvider(entries, provider);
  res.setHeader('X-Zylos-Provider', entry.component);
  return entry;
}

async function transcribe(req, res, url, entries, root) {
  const provider = url.searchParams.get('provider') ?? undefined;
  validateProvider(provider);
  const fields = {};
  for (const field of ['language', 'model', 'timestamps']) {
    const value = url.searchParams.get(field);
    if (value !== null) fields[field] = value;
  }
  if (fields.timestamps !== undefined && !['true', 'false'].includes(fields.timestamps)) throw new SpeechError('invalid_request', 'Invalid timestamps');
  let options;
  try {
    if (url.searchParams.has('provider_options')) options = JSON.parse(url.searchParams.get('provider_options'));
    validateOptions(options);
  } catch { throw new SpeechError('invalid_request', 'Invalid provider_options'); }
  const [mime, ...parameters] = String(req.headers['content-type'] || '').toLowerCase().split(';').map(value => value.trim());
  let format = mime;
  let body = await readAudio(req, readUploadLimit(root));
  const entry = choose(entries.stt, provider, res);
  const info = (await providerInfo(entry)).stt;
  if (format === 'audio/pcm') {
    const rates = parameters.filter(value => /^rate\s*=/.test(value));
    if (rates.length !== 1 || !/^rate\s*=\s*16000$/.test(rates[0])) throw new SpeechError('unsupported_format');
    if (body.length / 32000 > info.max_seconds) throw new SpeechError('input_too_long');
    body = pcmToWav(body);
    format = 'audio/wav';
  }
  if (!info.input_formats.includes(format)) throw new SpeechError('unsupported_format');
  const localWarnings = unsupported(info, { ...fields, timestamps: fields.timestamps === 'true' ? true : undefined });
  for (const warning of localWarnings) delete fields[warning.field];
  const query = new URLSearchParams(fields);
  const providerOptions = selectedOptions(options, entry.component);
  if (providerOptions !== undefined) query.set('provider_options', JSON.stringify(providerOptions));
  const result = await callProvider(entry, '/v1/stt/transcribe?' + query, {
    method: 'POST', headers: { 'Content-Type': format }, body,
  }, response => response.json());
  if (!object(result) || typeof result.text !== 'string') throw new SpeechError('provider_error', 'Invalid transcription');
  const { text, language, duration_ms, segments } = result;
  if ((language !== undefined && typeof language !== 'string') ||
      (duration_ms !== undefined && (!Number.isFinite(duration_ms) || duration_ms < 0)) ||
      (segments !== undefined && !Array.isArray(segments))) throw new SpeechError('provider_error', 'Invalid transcription metadata');
  sendJson(res, 200, { text, language, duration_ms, segments, provider: entry.component,
    warnings: mergeWarnings(localWarnings, warnings(result.warnings)) });
}

function validateTts(body) {
  if (!object(body) || typeof body.text !== 'string' || !body.text.trim()) throw new SpeechError('invalid_request');
  validateProvider(body.provider);
  if ([...body.text].length > 4096) throw new SpeechError('input_too_long');
  for (const field of ['voice', 'language', 'format', 'instructions']) {
    if (body[field] !== undefined && typeof body[field] !== 'string') throw new SpeechError('invalid_request', 'Invalid ' + field);
  }
  if (body.speed !== undefined && (typeof body.speed !== 'number' || !Number.isFinite(body.speed) || body.speed <= 0)) throw new SpeechError('invalid_request', 'Invalid speed');
  if (body.stream !== undefined && typeof body.stream !== 'boolean') throw new SpeechError('invalid_request', 'Invalid stream flag');
  validateOptions(body.provider_options);
}

async function synthesize(req, res, entries) {
  let body;
  try { body = await readJsonBody(req, 64 * 1024); }
  catch (error) { throw new SpeechError(error.status === 413 ? 'input_too_long' : 'invalid_request'); }
  validateTts(body);
  const entry = choose(entries.tts, body.provider, res);
  const info = (await providerInfo(entry)).tts;
  const { text, voice, language, speed, instructions, format = 'wav' } = body;
  if ((!body.stream || info.stream_output === true) && [...text].length > info.max_chars) throw new SpeechError('input_too_long');
  if (!info.output_formats.includes(format)) throw new SpeechError('unsupported_format');
  const fields = { text, voice, language, speed, instructions, format, stream: false };
  const localWarnings = unsupported(info, fields);
  for (const warning of localWarnings) delete fields[warning.field];
  fields.provider_options = selectedOptions(body.provider_options, entry.component);
  if (body.stream) {
    const { streamTts } = await import('./speech-tts-stream.js');
    await streamTts(res, entry, fields, info, localWarnings);
    return;
  }
  const result = await callProvider(entry, '/v1/tts/synthesize', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(fields),
  }, async response => {
    const contentType = response.headers.get('content-type');
    if (!contentType?.startsWith('audio/')) throw new SpeechError('provider_error', 'Invalid audio response');
    const header = response.headers.get('X-Zylos-Warnings');
    const data = Buffer.from(await response.arrayBuffer());
    if (!data.length) throw new SpeechError('provider_error', 'Empty audio response');
    return { data, contentType, warnings: warnings(header === null ? undefined : JSON.parse(header)) };
  });
  const combined = mergeWarnings(...[localWarnings, result.warnings].map(list => list.map(({ code, field }) => ({ code, field }))));
  if (combined.length) res.setHeader('X-Zylos-Warnings', JSON.stringify(combined).replace(/[^\x20-\x7e]/g, char =>
    '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0')));
  res.writeHead(200, { 'Content-Type': result.contentType, 'Cache-Control': 'no-store' });
  res.end(result.data);
}

export async function handleSpeechRoutes(req, res, url, { auth, root }) {
  const { pathname } = url;
  const discovery = req.method === 'GET' && pathname === '/api/capabilities/v1';
  const stt = req.method === 'POST' && pathname === '/api/capabilities/v1/stt/transcribe';
  const tts = req.method === 'POST' && pathname === '/api/capabilities/v1/tts/synthesize';
  if (!discovery && !stt && !tts) return false;
  const scope = auth.resolveAuthContext(req)?.scope;
  if (!(discovery ? hasPermission(scope, 'stt.use') || hasPermission(scope, 'tts.use') : hasPermission(scope, stt ? 'stt.use' : 'tts.use'))) {
    sendJson(res, 403, { error: 'insufficient_scope', required: stt || discovery ? 'stt.use' : 'tts.use' });
    return true;
  }
  try {
    const entries = (await loadCoreModule('provider-info.js')).providerEntries(root);
    if (discovery) sendJson(res, 200, await discover(entries, scope));
    else if (stt) await transcribe(req, res, url, entries, root);
    else await synthesize(req, res, entries);
  } catch (error) {
    const code = error instanceof SpeechError ? error.code : 'provider_error';
    const [status, recoverable] = ERRORS[code];
    sendJson(res, status, { error: { code, message: error instanceof SpeechError ? error.message : code, recoverable } });
  }
  return true;
}
