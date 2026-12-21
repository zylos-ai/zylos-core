import test from 'node:test';
import assert from 'node:assert/strict';
import { createDictation } from '../public/js/wb/speech-dictation.js';

// Lifetime of the Dashboard microphone controller, against fake browser APIs and a manual clock.

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

// Lets every pending promise callback run.
async function settle() {
  for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve));
}

/** A fake window: timers only fire on `advance`, and every microphone, audio graph and socket is recorded. */
function fakeBrowser({ answerFlush = true } = {}) {
  const log = [];
  let now = 0, nextTimer = 1;
  const timers = new Map();
  const tracks = [], nodes = [], sockets = [], contexts = [];
  const microphone = { requests: [] };

  class FakeAudioContext {
    constructor(options) {
      this.options = options;
      this.state = 'running';
      this.currentTime = 0;
      this.destination = {};
      this.audioWorklet = { addModule: async () => {} };
      contexts.push(this);
    }
    createMediaStreamSource() {
      return { connect() {} };
    }
    async resume() {}
    async close() {
      this.state = 'closed';
    }
  }
  class FakeWorkletNode {
    constructor() {
      this.connected = true;
      this.port = {
        onmessage: null,
        postMessage: message => {
          log.push(`worklet:${message}`);
          if (message === 'flush' && answerFlush) queueMicrotask(() => {
            // Like the real worklet: the partly filled last chunk goes out before the answer.
            if (this.tail) this.port.onmessage?.({ data: this.tail });
            this.port.onmessage?.({ data: 'flushed' });
          });
        }
      };
      nodes.push(this);
    }
    connect() {}
    disconnect() { this.connected = false; }
    // What the AudioWorklet posts while the microphone is live.
    emit(data) { this.port.onmessage?.({ data }); }
  }
  class FakeWebSocket {
    constructor(url, protocols) {
      this.url = String(url);
      this.protocols = protocols;
      this.readyState = 0;
      this.sent = [];
      sockets.push(this);
      log.push('ws:new');
    }
    send(data) { this.sent.push(data); }
    close() { this.readyState = 3; }
    open() {
      this.readyState = 1;
      this.onopen?.();
    }
    receive(message) { this.onmessage?.({ data: JSON.stringify(message) }); }
  }

  const view = {
    isSecureContext: true,
    location: { href: 'https://dashboard.test/' },
    AudioContext: FakeAudioContext,
    AudioWorkletNode: FakeWorkletNode,
    WebSocket: FakeWebSocket,
    navigator: {
      mediaDevices: {
        getUserMedia() {
          log.push('getUserMedia');
          const request = deferred();
          microphone.requests.push(request);
          return request.promise;
        }
      }
    },
    setTimeout(fn, ms) {
      const id = nextTimer++;
      timers.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimeout(id) { timers.delete(id); }
  };

  return {
    view, log, tracks, nodes, sockets, contexts, microphone,
    get now() { return now; },
    /** A granted microphone stream with one track. */
    stream() {
      const track = { stopped: false, stop() { this.stopped = true; log.push('track:stop'); } };
      tracks.push(track);
      return { getTracks: () => [track] };
    },
    /** Moves the clock, firing due timers in order. */
    async advance(ms) {
      // Pending callbacks run first, so timers they set before `now + ms` fire in this advance.
      await settle();
      const end = now + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].fn();
        await settle();
      }
      now = end;
      await settle();
    }
  };
}

function ticketFetch(browser, calls = []) {
  return async (url, init) => {
    calls.push({ url, at: browser.now });
    browser.log.push('fetch:ticket');
    if (init.signal?.aborted) throw new DOMException('aborted', 'AbortError');
    return { ok: true, status: 200, json: async () => ({ ticket: 'abc' }) };
  };
}

function dictation(browser, fetcher) {
  const states = [], errors = [], texts = [];
  const controller = createDictation({
    view: browser.view,
    fetch: fetcher,
    onState: state => states.push(state),
    onError: code => errors.push(code),
    onText: (value, meta) => texts.push({ ...value, ...meta })
  });
  return { controller, states, errors, texts };
}

test('the ticket is requested only after a slow microphone permission, so it is fresh when the socket opens', async () => {
  const browser = fakeBrowser();
  const calls = [];
  const { controller, errors } = dictation(browser, ticketFetch(browser, calls));
  void controller.start('');
  await settle();
  // The user takes 31 s to answer the permission prompt: a ticket (30 s lifetime) issued at click time would expire.
  await browser.advance(31_000);
  assert.equal(calls.length, 0);
  browser.microphone.requests[0].resolve(browser.stream());
  await settle();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].at, 31_000);
  assert.deepEqual(browser.log.slice(0, 3), ['getUserMedia', 'fetch:ticket', 'ws:new']);
  assert.deepEqual(browser.sockets[0].protocols.at(-1), 'ticket.abc');
  assert.deepEqual(errors, []);
});

test('cancel turns a live microphone off and closes the socket', async () => {
  const browser = fakeBrowser();
  const { controller, states } = dictation(browser, ticketFetch(browser));
  void controller.start('');
  await settle();
  browser.microphone.requests[0].resolve(browser.stream());
  await settle();
  browser.sockets[0].open();
  browser.sockets[0].receive({ type: 'ready' });
  await settle();
  controller.cancel();
  assert.equal(browser.tracks[0].stopped, true);
  assert.equal(browser.sockets[0].readyState, 3);
  assert.equal(states.at(-1), 'idle');
});

test('a microphone granted after cancel or stop is turned off at once and never connects', async () => {
  for (const end of ['cancel', 'stop']) {
    const browser = fakeBrowser();
    const calls = [];
    const { controller, states } = dictation(browser, ticketFetch(browser, calls));
    void controller.start('');
    await settle();
    controller[end]();
    assert.equal(controller.state, 'idle');
    browser.microphone.requests[0].resolve(browser.stream());
    await settle();
    assert.equal(browser.tracks[0].stopped, true, `${end}: late stream stopped`);
    assert.equal(calls.length, 0, `${end}: no ticket`);
    assert.equal(browser.sockets.length, 0, `${end}: no socket`);
    assert.equal(states.at(-1), 'idle');
  }
});

test('stop while waiting for ready turns the microphone off promptly and sends the held audio once ready', async () => {
  const browser = fakeBrowser();
  const { controller, states } = dictation(browser, ticketFetch(browser));
  void controller.start('');
  await settle();
  browser.microphone.requests[0].resolve(browser.stream());
  await settle();
  const [socket] = browser.sockets;
  const [node] = browser.nodes;
  socket.open();
  node.emit({ label: 'chunk-1' });
  node.tail = { label: 'tail' };
  controller.stop();
  await settle();
  assert.equal(states.at(-1), 'finishing');
  // The worklet is flushed, then the tracks stop, without the server ever saying ready.
  assert.ok(browser.log.includes('worklet:flush'));
  assert.equal(browser.tracks[0].stopped, true);
  assert.equal(node.connected, false);
  node.emit({ label: 'chunk-after-stop' });
  // Ready arrives later: the audio from before Stop, including the flushed last chunk, goes out, then the segment is
  // closed; nothing captured after Stop.
  socket.receive({ type: 'ready' });
  await settle();
  const sent = socket.sent.map(data => (typeof data === 'string' ? JSON.parse(data).type : data.label));
  assert.deepEqual(sent, ['start', 'chunk-1', 'tail', 'commit', 'end']);
});

test('stop while waiting for ready bounds the flush when the worklet never answers', async () => {
  const browser = fakeBrowser({ answerFlush: false });
  const { controller } = dictation(browser, ticketFetch(browser));
  void controller.start('');
  await settle();
  browser.microphone.requests[0].resolve(browser.stream());
  await settle();
  browser.sockets[0].open();
  controller.stop();
  await settle();
  assert.equal(browser.tracks[0].stopped, false);
  await browser.advance(500);
  assert.equal(browser.tracks[0].stopped, true);
});

test('a server that never gets ready ends the dictation with a timeout and releases the microphone', async () => {
  const browser = fakeBrowser();
  const { controller, states, errors, texts } = dictation(browser, ticketFetch(browser));
  void controller.start('Draft');
  await settle();
  browser.microphone.requests[0].resolve(browser.stream());
  await settle();
  browser.sockets[0].open();
  await browser.advance(19_999);
  assert.deepEqual(errors, []);
  await browser.advance(1);
  assert.deepEqual(errors, ['provider_timeout']);
  assert.equal(states.at(-1), 'idle');
  assert.equal(browser.tracks[0].stopped, true);
  assert.equal(browser.sockets[0].readyState, 3);
  assert.equal(browser.contexts[0].state, 'closed');
  assert.deepEqual(texts.at(-1), { committed: 'Draft', interim: '', text: 'Draft', done: true });
});

test('a slow startup keeps all audio until ready, and a full startup buffer ends the dictation visibly', async () => {
  const slow = fakeBrowser();
  const kept = dictation(slow, ticketFetch(slow));
  void kept.controller.start('');
  await settle();
  slow.microphone.requests[0].resolve(slow.stream());
  await settle();
  slow.sockets[0].open();
  // 20 s of 100 ms chunks: the whole startup deadline.
  for (let i = 0; i < 200; i += 1) slow.nodes[0].emit({ label: `chunk-${i}` });
  slow.sockets[0].receive({ type: 'ready' });
  await settle();
  const audio = slow.sockets[0].sent.filter(data => typeof data !== 'string');
  assert.equal(audio.length, 200, 'no chunk dropped before ready');
  assert.deepEqual(kept.errors, []);

  const full = fakeBrowser();
  const ended = dictation(full, ticketFetch(full));
  void ended.controller.start('');
  await settle();
  full.microphone.requests[0].resolve(full.stream());
  await settle();
  full.sockets[0].open();
  for (let i = 0; i < 400; i += 1) full.nodes[0].emit({ label: `chunk-${i}` });
  await settle();
  assert.deepEqual(ended.errors, ['provider_timeout'], 'the cap is reported, not silent');
  assert.equal(ended.states.at(-1), 'idle');
  assert.equal(full.tracks[0].stopped, true);
});
