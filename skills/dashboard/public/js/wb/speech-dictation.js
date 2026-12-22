// Microphone dictation: captures 16 kHz PCM with an AudioWorklet and streams it to the speech WebSocket.
import { createTranscript, STT_PROTOCOL, STT_RATE, STT_STREAM_PATH, STT_TICKET_PATH } from './speech-client.js';

const WORKLET_URL = new URL('./speech-capture-worklet.js', import.meta.url);
// A batch-emulated provider may take up to 120 s to transcribe the last segment.
const FINISH_TIMEOUT_MS = 130_000;
const FLUSH_TIMEOUT_MS = 500;
// From requesting the ticket to the server's ready event (provider connection included).
const READY_TIMEOUT_MS = 20_000;
// Audio captured before the server is ready is held back for the whole startup deadline (100 ms chunks, plus 2 s for
// capture setup and the final flush). Reaching the cap ends the dictation visibly instead of dropping speech.
const MAX_QUEUED_CHUNKS = READY_TIMEOUT_MS / 100 + 20;

/** Error code from a speech JSON error body (`{error:"code"}` or `{error:{code}}`). */
export function speechErrorCode(payload, fallback = 'generic') {
  const error = payload?.error;
  return (typeof error === 'string' ? error : error?.code) || fallback;
}

function microphoneError(error) {
  return error?.name === 'NotAllowedError' || error?.name === 'SecurityError' ? 'microphone_denied' : 'microphone_unavailable';
}

/**
 * One dictation at a time. `onText(view, {done})` receives the transcript view (committed + interim text);
 * `onState(state)` receives idle / starting / listening / finishing; `onError(code)` an error code.
 */
export function createDictation({ view = globalThis, fetch: fetcher = globalThis.fetch, endpoint = path => path,
  onText = () => {}, onState = () => {}, onError = () => {} } = {}) {
  let session = null;

  const setState = (current, state) => {
    if (session !== current) return;
    current.state = state;
    onState(state);
  };

  async function ticket(current) {
    const response = await fetcher(endpoint(STT_TICKET_PATH), { method: 'POST', signal: current.abort.signal });
    let payload = null;
    try { payload = await response.json(); } catch { /* reported below */ }
    if (!response.ok || typeof payload?.ticket !== 'string') throw { speech: speechErrorCode(payload, response.ok ? 'generic' : `http_${response.status}`) };
    return payload.ticket;
  }

  async function capture(current, stream) {
    const Context = view.AudioContext || view.webkitAudioContext;
    // Each context belongs to the session as soon as it exists, so release() closes it whatever fails next.
    let context = current.context = new Context({ sampleRate: STT_RATE });
    let source;
    try {
      source = context.createMediaStreamSource(stream);
    } catch {
      // Some browsers refuse a microphone source at a context rate other than the device's; resample in the worklet.
      await context.close().catch(() => {});
      if (current.closed) return;
      context = current.context = new Context();
      source = context.createMediaStreamSource(stream);
    }
    await context.audioWorklet.addModule(WORKLET_URL);
    if (current.closed) return;
    const node = new view.AudioWorkletNode(context, 'zylos-speech-capture');
    current.node = node;
    node.port.onmessage = event => {
      if (event.data === 'flushed') {
        current.flushed?.();
        return;
      }
      if (current.closed || current.stopped && !current.flushing) return;
      if (current.ready && current.ws?.readyState === 1) current.ws.send(event.data);
      else if (current.queue.length < MAX_QUEUED_CHUNKS) current.queue.push(event.data);
      else fail(current, 'provider_timeout');
    };
    source.connect(node);
    // The worklet writes no output; connecting it keeps the graph pulling it in every browser.
    node.connect(context.destination);
    await context.resume?.();
  }

  function connect(current, value) {
    const url = new URL(endpoint(STT_STREAM_PATH), view.location.href);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new view.WebSocket(url, [STT_PROTOCOL, `ticket.${value}`]);
    current.ws = ws;
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => {
      if (session !== current) return;
      ws.send(JSON.stringify({ type: 'start', format: { encoding: 'pcm_s16le', rate: STT_RATE, channels: 1 }, interim: true, endpointing: 'auto' }));
    };
    ws.onmessage = event => {
      if (typeof event.data !== 'string' || session !== current) return;
      let message;
      try { message = JSON.parse(event.data); } catch { return; }
      if (message.type === 'ready') {
        current.ready = true;
        view.clearTimeout(current.readyTimer);
        for (const chunk of current.queue.splice(0)) ws.send(chunk);
        if (current.stopped) void sendEnd(current);
        else setState(current, 'listening');
      } else if (message.type === 'partial' || message.type === 'final') {
        if (current.transcript.apply(message)) onText(current.transcript.view(), { done: false });
      } else if (message.type === 'error') {
        current.reported = true;
        onError(message.code || 'generic');
      } else if (message.type === 'done') {
        current.done = true;
        ws.close(1000);
        finish(current);
      }
    };
    ws.onclose = () => {
      if (session !== current) return;
      if (!current.done && !current.reported) onError('connection_lost');
      finish(current);
    };
  }

  // Turns the microphone off: tracks stopped (the browser's recording indicator goes out) and the worklet silenced.
  function stopTracks(current) {
    for (const track of current.stream?.getTracks?.() ?? []) track.stop();
    try { current.node?.disconnect(); } catch { /* already disconnected */ }
    if (current.node) current.node.port.onmessage = null;
  }

  function release(current) {
    current.closed = true;
    current.abort.abort();
    view.clearTimeout(current.finishTimer);
    view.clearTimeout(current.readyTimer);
    current.flushed?.();
    stopTracks(current);
    void current.context?.close?.().catch(() => {});
    if (current.ws && current.ws.readyState < 2) current.ws.close(1000);
  }

  function finish(current) {
    if (session !== current) return;
    release(current);
    current.transcript.dropInterim();
    session = null;
    onText(current.transcript.view(), { done: true });
    onState('idle');
  }

  function fail(current, code) {
    if (session !== current) return;
    current.reported = true;
    onError(code);
    finish(current);
  }

  // Takes what the worklet still holds (at most FLUSH_TIMEOUT_MS), then turns the microphone off. Runs once per
  // session, on stop, whether or not the server is ready: audio before ready waits in the queue.
  function stopCapture(current) {
    current.captureStopped ??= (async () => {
      if (current.node && !current.closed) {
        current.flushing = true;
        await new Promise(resolve => {
          current.flushed = resolve;
          view.setTimeout(resolve, FLUSH_TIMEOUT_MS);
          current.node.port.postMessage('flush');
        });
        current.flushing = false;
      }
      stopTracks(current);
    })();
    return current.captureStopped;
  }

  async function sendEnd(current) {
    if (current.ending || session !== current) return;
    current.ending = true;
    await stopCapture(current);
    if (session !== current || current.ws?.readyState !== 1) return;
    current.ws.send(JSON.stringify({ type: 'commit' }));
    current.ws.send(JSON.stringify({ type: 'end' }));
    view.clearTimeout(current.finishTimer);
    current.finishTimer = view.setTimeout(() => fail(current, 'provider_timeout'), FINISH_TIMEOUT_MS);
  }

  return {
    get state() { return session?.state ?? 'idle'; },
    async start(prefix = '') {
      if (session) return;
      const current = session = { state: 'idle', transcript: createTranscript(prefix), queue: [], abort: new AbortController() };
      setState(current, 'starting');
      if (view.isSecureContext === false) return fail(current, 'insecure_context');
      const media = view.navigator?.mediaDevices;
      if (!media?.getUserMedia || !view.AudioWorkletNode || !(view.AudioContext || view.webkitAudioContext)) return fail(current, 'microphone_unavailable');
      // The microphone first: the permission prompt can take any time, and a ticket lives only 30 s, so the ticket is
      // requested right before connecting. A stream that arrives after a cancel is turned off at once.
      try {
        current.stream = await media.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      } catch (error) {
        return fail(current, microphoneError(error));
      }
      if (session !== current) return release(current);
      try {
        await capture(current, current.stream);
      } catch {
        if (session !== current) return release(current);
        return fail(current, 'microphone_unavailable');
      }
      if (session !== current) return release(current);
      // Ticket, connection and the server's ready together get READY_TIMEOUT_MS.
      current.readyTimer = view.setTimeout(() => { if (!current.ready) fail(current, 'provider_timeout'); }, READY_TIMEOUT_MS);
      let issued;
      try {
        issued = await ticket(current);
      } catch (error) {
        if (session !== current) return release(current);
        return fail(current, error?.speech || 'connection_lost');
      }
      if (session !== current) return release(current);
      connect(current, issued);
    },
    // Stops the microphone, closes the segment and waits for the remaining finals.
    stop() {
      const current = session;
      if (!current || current.stopped) return;
      current.stopped = true;
      setState(current, 'finishing');
      // Stopped before the connection opened: nothing was transcribed yet, so end quietly.
      if (!current.ws) return finish(current);
      // The microphone goes off now, ready or not; the end goes out once the server is ready (bounded by its timeout).
      void stopCapture(current);
      if (current.ready) void sendEnd(current);
    },
    // Drops the session without touching the input (conversation switch, page teardown).
    cancel() {
      const current = session;
      if (!current) return;
      session = null;
      release(current);
      onState('idle');
    }
  };
}
