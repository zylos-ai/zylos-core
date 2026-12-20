// Read-aloud: streams synthesized PCM over SSE and plays it gaplessly with Web Audio.
import { createSseParser, decodePcm, splitForSynthesis, TTS_SYNTHESIZE_PATH } from './speech-client.js';
import { speechErrorCode } from './speech-dictation.js';

/**
 * Plays one message at a time. `onState(key, state)` receives loading / playing / idle for the message key;
 * `onError(code, key)` an error code for that message. Starting another message stops the current one, and a stopped
 * session reports nothing more.
 */
export function createReadAloud({ view = globalThis, fetch: fetcher = globalThis.fetch, endpoint = path => path,
  onState = () => {}, onError = () => {} } = {}) {
  let session = null;

  const setState = (current, state) => {
    if (session !== current || current.state === state) return;
    current.state = state;
    onState(current.key, state);
  };
  // Only the session still playing may report; checked after every await.
  const report = (current, code) => {
    if (session === current && !current.abort.signal.aborted) onError(code, current.key);
  };

  function stop() {
    const current = session;
    if (!current) return;
    session = null;
    current.abort.abort();
    view.clearTimeout(current.endTimer);
    for (const source of current.sources) {
      try { source.stop(); } catch { /* not started or already ended */ }
    }
    void current.context.close?.().catch(() => {});
    onState(current.key, 'idle');
  }

  function schedule(current, format, base64) {
    const channels = format.channels || 1;
    const data = decodePcm(base64, channels, view.atob?.bind(view));
    if (!data[0].length) return;
    const { context } = current;
    const buffer = context.createBuffer(channels, data[0].length, format.rate);
    data.forEach((samples, channel) => buffer.copyToChannel(samples, channel));
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(context.destination);
    current.next = Math.max(current.next, context.currentTime);
    source.start(current.next);
    current.next += buffer.duration;
    current.sources.add(source);
    source.onended = () => current.sources.delete(source);
    setState(current, 'playing');
  }

  // Returns false when the stream ended with an error.
  async function speak(current, text) {
    const response = await fetcher(endpoint(TTS_SYNTHESIZE_PATH), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify({ text, stream: true }),
      signal: current.abort.signal
    });
    if (!response.ok || !response.body) {
      let payload = null;
      try { payload = await response.json(); } catch { /* reported below */ }
      report(current, speechErrorCode(payload, `http_${response.status}`));
      return false;
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const parse = createSseParser();
    let format = null;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (session !== current) return false;
        const records = parse(done ? decoder.decode() : decoder.decode(value, { stream: true }));
        for (const { event, data } of records) {
          if (event === 'start') format = data.format;
          else if (event === 'audio' && format && typeof data.data === 'string') schedule(current, format, data.data);
          else if (event === 'error') {
            report(current, data.code || 'generic');
            return false;
          } else if (event === 'done') return true;
        }
        if (done) {
          report(current, 'connection_lost');
          return false;
        }
      }
    } finally {
      // Releases the response stream on every exit (done, error, stop or a newer session).
      void reader.cancel().catch(() => {});
    }
  }

  async function run(current, parts) {
    try {
      for (const part of parts) {
        if (!(await speak(current, part)) || session !== current) break;
      }
    } catch {
      report(current, 'connection_lost');
    }
    if (session !== current) return;
    // Let the queued audio finish, then report idle.
    const remaining = Math.max(0, current.next - current.context.currentTime);
    current.endTimer = view.setTimeout(() => { if (session === current) stop(); }, remaining * 1000 + 50);
  }

  return {
    get key() { return session?.key ?? null; },
    stop,
    // Must be called from the click handler: browsers start audio only in response to a user gesture.
    toggle(key, text) {
      if (session?.key === key) {
        stop();
        return;
      }
      stop();
      const parts = splitForSynthesis(text);
      if (!parts.length) {
        onError('nothing_to_read', key);
        return;
      }
      const Context = view.AudioContext || view.webkitAudioContext;
      let context;
      try {
        context = new Context();
      } catch {
        context = null;
      }
      if (!context) {
        onError('generic', key);
        return;
      }
      const current = session = { key, state: 'idle', context, sources: new Set(), next: 0, abort: new AbortController() };
      setState(current, 'loading');
      // resume() is called synchronously, inside the click's user gesture. Audio that cannot start would leave the
      // button loading: report it and go idle.
      let resumed;
      try {
        resumed = context.resume?.();
      } catch (error) {
        resumed = Promise.reject(error);
      }
      Promise.resolve(resumed).catch(() => {
        report(current, 'generic');
        if (session === current) stop();
      });
      void run(current, parts);
    }
  };
}
