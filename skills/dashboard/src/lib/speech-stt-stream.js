import crypto from 'node:crypto';
import { acceptObserverWebSocket, rejectObserverUpgrade, connectObserverWebSocket } from './observer-websocket.js';
import { loadCoreModule } from './core-modules.js';
import {
  ERRORS, SpeechError, providerInfo, pcmToWav, callProvider, validateOptions,
  selectedOptions, sttStreamInfo, warnings, validateProvider, selectProvider,
} from './speech-routes.js';

export { STT_STREAM_PATH } from '../../public/js/wb/dashboard-routes.js';

const FRAME_LIMIT = 64 * 1024;
const SESSION_MS = 600_000;
const IDLE_MS = 30_000;
const PERMISSION_MS = 60_000;
const BYTES_PER_SECOND = 32000;

function startOptions(event, entry) {
  if (event.format?.encoding !== 'pcm_s16le' || event.format.rate !== 16000 || event.format.channels !== 1 ||
      (event.language !== undefined && typeof event.language !== 'string') ||
      (event.interim !== undefined && typeof event.interim !== 'boolean') ||
      (event.endpointing !== undefined && !['client', 'auto'].includes(event.endpointing))) {
    throw new SpeechError('invalid_request');
  }
  validateOptions(event.provider_options);
  return { type: 'start', format: event.format, language: event.language, interim: event.interim ?? true,
    endpointing: event.endpointing ?? 'client', provider_options: selectedOptions(event.provider_options, entry.component) };
}

function session(client, auth, context, root) {
  const abort = new AbortController();
  let idle;
  let ended = false;
  let entry, info, start, upstream, nativeReady = false;
  let segment = 0;
  let nextFinal = 0;
  let transcript = '';
  const finals = new Map();
  let chunks = [];
  let bytes = 0;
  let queuedBytes = 0;
  let inFlight = 0;
  let pending = Promise.resolve();
  let phase = 'start';
  const send = event => {
    if (!abort.signal.aborted) client.sendText(JSON.stringify(event));
  };
  function cleanup() {
    if (abort.signal.aborted) return;
    abort.abort();
    clearTimeout(idle);
    clearTimeout(lifetime);
    clearInterval(permission);
    upstream?.destroy();
    chunks = [];
    finals.clear();
  }
  function fail(error) {
    if (abort.signal.aborted) return;
    const code = error instanceof SpeechError ? error.code : 'provider_error';
    send({ type: 'error', code, message: error instanceof SpeechError ? error.message : code, recoverable: ERRORS[code]?.[1] ?? false });
    cleanup();
    client.close(1008);
  }
  function touch() {
    clearTimeout(idle);
    if (inFlight || abort.signal.aborted) return;
    idle = setTimeout(() => fail(new SpeechError('provider_timeout')), IDLE_MS);
    idle.unref?.();
  }
  function done() {
    send({ type: 'done', text: transcript });
    cleanup();
    client.close();
  }
  function releaseFinal(event) {
    if (!Number.isSafeInteger(event.seg) || event.seg < 0 || typeof event.text !== 'string') throw new SpeechError('provider_error');
    if (event.seg < nextFinal || finals.has(event.seg)) return;
    if (event.seg - nextFinal > 1024) throw new SpeechError('provider_error');
    finals.set(event.seg, { type: 'final', seg: event.seg, text: event.text, start_ms: event.start_ms, end_ms: event.end_ms });
    while (finals.has(nextFinal)) {
      const final = finals.get(nextFinal);
      finals.delete(nextFinal++);
      transcript += final.text;
      send(final);
    }
  }

  function commit(auto = false) {
    if (!bytes) return;
    const audio = Buffer.concat(chunks, bytes);
    chunks = [];
    bytes = 0;
    const id = segment++;
    queuedBytes += audio.length;
    inFlight++;
    touch();
    if (auto) send({ type: 'warning', code: 'segment_auto_committed', seg: id });
    pending = pending.then(async () => {
      if (abort.signal.aborted) return;
      const query = new URLSearchParams();
      if (start.language !== undefined) query.set('language', start.language);
      if (start.provider_options !== undefined) query.set('provider_options', JSON.stringify(start.provider_options));
      const result = await callProvider(entry, '/v1/stt/transcribe?' + query, {
        method: 'POST', headers: { 'Content-Type': 'audio/wav' }, body: pcmToWav(audio), signal: abort.signal,
      }, response => response.json());
      if (typeof result?.text !== 'string') throw new SpeechError('provider_error');
      if (abort.signal.aborted) return;
      queuedBytes -= audio.length;
      for (const warning of warnings(result.warnings)) send({ type: 'warning', ...warning, seg: id });
      releaseFinal({ seg: id, text: result.text });
    }).catch(fail).finally(() => {
      inFlight--;
      touch();
    });
  }

  async function begin(event) {
    validateProvider(event.provider);
    const { providerEntries } = await loadCoreModule('provider-info.js');
    entry = selectProvider(providerEntries(root).stt, event.provider);
    start = startOptions(event, entry);
    info = (await providerInfo(entry)).stt;
    if (abort.signal.aborted) return;
    const effective = sttStreamInfo(info);
    const initialWarnings = start.interim && effective.interim === false ? [{ code: 'interim_unavailable' }] : [];
    if (!effective.native) {
      phase = 'audio';
      touch();
      send({ type: 'ready', session: crypto.randomUUID(), provider: entry.component, effective, warnings: initialWarnings });
      return;
    }
    try {
      const [host, port] = entry.declaration.target.split(':');
      upstream = await connectObserverWebSocket({ host, port: Number(port), path: '/v1/stt/stream', signal: abort.signal });
    } catch {
      throw new SpeechError('provider_unreachable');
    }
    if (abort.signal.aborted) { upstream.destroy(); return; }
    upstream.on('close', () => { if (!abort.signal.aborted) fail(new SpeechError('provider_unreachable')); });
    upstream.on('error', () => fail(new SpeechError('provider_error')));
    upstream.on('message', message => {
      try {
        const event = JSON.parse(message);
        touch();
        if (event.type === 'ready' && !nativeReady) {
          nativeReady = true;
          phase = 'audio';
          send({ type: 'ready', session: crypto.randomUUID(), provider: entry.component,
            effective: { native: true, interim: start.interim ? effective.interim : false,
              endpointing: start.endpointing === 'auto' ? effective.endpointing : 'client' },
            warnings: [...initialWarnings, ...warnings(event.warnings)] });
        } else if (!nativeReady) throw new SpeechError('provider_error');
        else if (event.type === 'partial' && start.interim && Number.isSafeInteger(event.seg) && event.seg >= nextFinal && !finals.has(event.seg) && typeof event.text === 'string') {
          send({ type: 'partial', seg: event.seg, text: event.text });
        } else if (event.type === 'final') releaseFinal(event);
        else if (event.type === 'warning') send({ type: 'warning', ...warnings([event])[0], seg: event.seg });
        else if (event.type === 'error') {
          if (event.recoverable === true && Object.hasOwn(ERRORS, event.code)) {
            send({ type: 'error', code: event.code, message: String(event.message), recoverable: true });
          } else throw new SpeechError(Object.hasOwn(ERRORS, event.code) ? event.code : 'provider_error');
        } else if (event.type === 'done' && ended && !finals.size) done();
        else if (event.type !== 'partial') throw new SpeechError('provider_error');
      } catch (error) { fail(error); }
    });
    upstream.activate();
    upstream.sendText(JSON.stringify(start));
  }

  function audio(buffer) {
    if (phase !== 'audio' || ended || buffer.length > FRAME_LIMIT || buffer.length % 2) throw new SpeechError('invalid_request');
    if (upstream) {
      upstream.sendBinary(buffer);
      return;
    }
    const limit = Math.max(2, Math.floor(Math.min(60, info.max_seconds) * BYTES_PER_SECOND / 2) * 2);
    if (queuedBytes + bytes + buffer.length > 2 * limit) throw new SpeechError('input_too_long');
    while (buffer.length) {
      const length = Math.min(limit - bytes, buffer.length);
      chunks.push(buffer.subarray(0, length));
      bytes += length;
      buffer = buffer.subarray(length);
      if (bytes === limit) commit(true);
    }
  }

  client.on('message', message => {
    try {
      touch();
      if (Buffer.isBuffer(message)) { audio(message); return; }
      const event = JSON.parse(message);
      if (!event || typeof event !== 'object' || Array.isArray(event)) throw new SpeechError('invalid_request');
      if (phase === 'start' && event.type === 'start') {
        phase = 'starting';
        void begin(event).catch(fail);
        return;
      }
      if (phase !== 'audio' || ended || !['commit', 'end'].includes(event.type)) throw new SpeechError('invalid_request');
      if (event.type === 'end') ended = true;
      if (upstream) {
        upstream.sendText(JSON.stringify({ type: event.type }));
      } else {
        commit();
        if (ended) void pending.then(done);
      }
    } catch (error) { fail(error instanceof SyntaxError ? new SpeechError('invalid_request') : error); }
  });
  const lifetime = setTimeout(() => fail(new SpeechError('input_too_long')), SESSION_MS);
  const permission = setInterval(() => {
    if (!auth.revalidateAuthContext(context, { permission: 'stt.use' })) fail(new SpeechError('insufficient_scope'));
  }, PERMISSION_MS);
  lifetime.unref?.();
  permission.unref?.();
  client.on('close', cleanup);
  client.on('error', error => fail(new SpeechError('invalid_request', error.message)));
  touch();
  client.activate();
  return cleanup;
}

export function createSttStream({ auth, root, tickets }) {
  const sessions = new Set();
  let closed = false;
  return {
    upgrade(req, socket, head, { principalId } = {}) {
      socket.on('error', () => socket.destroy());
      if (closed) { rejectObserverUpgrade(socket, 503, 'service_unavailable'); return; }
      const context = tickets.consume(req);
      if (!context || (principalId !== undefined && context.principalId !== principalId)) {
        rejectObserverUpgrade(socket, 403, 'insufficient_scope');
        return;
      }
      let client;
      try { client = acceptObserverWebSocket(req, socket, head, 'zylos.stt.v1'); }
      catch { rejectObserverUpgrade(socket, 400, 'invalid_request'); return; }
      const close = session(client, auth, context, root);
      sessions.add(client);
      client.once('close', () => { close(); sessions.delete(client); });
    },
    close() {
      closed = true;
      for (const client of sessions) client.destroy();
      sessions.clear();
    },
  };
}
