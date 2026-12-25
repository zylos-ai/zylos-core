// Run under a dedicated test user with isolated HOME, ZYLOS_DIR, PM2_HOME,
// short TMPDIR and TZ=Asia/Singapore. Only loopback fixtures are used.
// Covers stream authentication, STT segment contracts and SSE PCM synthesis.
// Run for changes at these boundaries; skip unrelated changes.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createSpeechTickets } from '../skills/dashboard/src/lib/speech-tickets.js';
import { createSttStream } from '../skills/dashboard/src/lib/speech-stt-stream.js';
import { handleSpeechRoutes, pcmToWav } from '../skills/dashboard/src/lib/speech-routes.js';
import { acceptObserverWebSocket, connectObserverWebSocket } from '../skills/dashboard/src/lib/observer-websocket.js';
import { hasPermission } from '../skills/dashboard/src/lib/api-key-scope.js';

const prefix = '/api/capabilities/v1';
const start = { type: 'start', format: { encoding: 'pcm_s16le', rate: 16000, channels: 1 } };

async function fixture(t, { native = false, mismatch = false, maxSeconds = 1, beforeTranscribe, nativeTts = false, wavLength, twoProviders = false } = {}) {
  for (const variable of ['HOME', 'ZYLOS_DIR', 'PM2_HOME', 'TMPDIR']) {
    assert.ok(process.env[variable] && process.env[variable] !== os.userInfo().homedir &&
      !process.env[variable].startsWith(os.userInfo().homedir + path.sep));
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'speech-stream-'));
  fs.mkdirSync(path.join(root, '.zylos'), { recursive: true });
  let scope = 'stt.use,tts.use';
  const auth = {
    resolveAuthContext: req => ({ kind: req.headers['x-fixture-cookie'] ? 'cookie' : 'api', scope }),
    revalidateAuthContext: (_context, options) => hasPermission(scope, options.permission) ? { scope } : null,
  };
  const tickets = createSpeechTickets(auth);
  const stream = createSttStream({ auth, root, tickets });
  const clients = new Set();
  const servers = [];
  t.after(async () => {
    stream.close();
    for (const client of clients) client.destroy();
    for (const server of servers) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  async function listen(handler) {
    const server = http.createServer(handler);
    servers.push(server);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    return server;
  }
  async function fake(component) {
    const calls = [];
    const starts = [];
    let reads = 0;
    const provider = await listen(async (req, res) => {
      if (req.url === '/v1/info') {
        reads++;
        res.end(JSON.stringify({ protocol: 1,
          stt: { batch: true, stream: native, interim: native, endpointing: 'client', max_seconds: maxSeconds,
            input_formats: ['audio/wav', 'audio/ogg', 'audio/webm', 'audio/mp4', 'audio/mpeg'], languages: [] },
          tts: { batch: true, stream_output: nativeTts, output_formats: ['wav'], max_chars: 4096, voices: [] },
        }));
        return;
      }
      const parts = [];
      for await (const chunk of req) parts.push(chunk);
      if (req.url.startsWith('/v1/stt/transcribe')) {
        calls.push(Buffer.concat(parts));
        await beforeTranscribe?.(calls.length);
        res.end(JSON.stringify({ text: 'segment' }));
      } else {
        calls.push(JSON.parse(Buffer.concat(parts)));
        if (nativeTts) {
          const events = [
            ['start', { format: start.format, warnings: [] }],
            ['audio', { seg: 0, data: 'AQACAA==' }],
            ['segment_end', { seg: 0, text: 'Hello.' }],
            mismatch ? ['error', { code: 'provider_error', message: 'Upstream failed' }] : ['done', {}],
          ];
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.end(events.map(([type, data]) => 'event: ' + type + '\ndata: ' + JSON.stringify(data) + '\n\n').join(''));
          return;
        }
        const data = pcmToWav(Buffer.from([1, 0, 2, 0]));
        if (wavLength !== undefined) {
          data.writeUInt32LE(wavLength, 4);
          data.writeUInt32LE(wavLength, 40);
        }
        if (mismatch && calls.length === 2) data.writeUInt32LE(8000, 24);
        res.writeHead(200, { 'Content-Type': 'audio/wav' });
        res.end(data);
      }
    });
    provider.on('upgrade', (req, socket, head) => {
      const ws = acceptObserverWebSocket(req, socket, head, 'zylos.stt.v1');
      clients.add(ws);
      ws.on('close', () => clients.delete(ws));
      ws.on('message', message => {
        if (Buffer.isBuffer(message)) return;
        const event = JSON.parse(message);
        if (event.type === 'start') {
          starts.push(event);
          ws.sendText(JSON.stringify({ type: 'ready', effective: { native: true, interim: true, endpointing: 'client' }, warnings: [] }));
          for (const item of [
            { type: 'partial', seg: 0, text: 'earlier' },
            { type: 'partial', seg: 0, text: 'corrected' },
            { type: 'final', seg: 1, text: 'second' },
            { type: 'final', seg: 0, text: 'first' },
            { type: 'partial', seg: 0, text: 'too late' },
          ]) ws.sendText(JSON.stringify(item));
        }
        if (event.type === 'end') ws.sendText(JSON.stringify({ type: 'done', text: 'wrong' }));
      });
      ws.activate();
    });
    const directory = path.join(root, '.claude/skills', component);
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, 'SKILL.md'),
      '---\nname: ' + component + '\nprovides:\n  protocol: 1\n  target: 127.0.0.1:' + provider.address().port + '\n  capabilities: [stt, tts]\n---\n');
    return { server: provider, calls, starts, reads: () => reads };
  }
  const a = await fake('fake');
  const b = twoProviders ? await fake('second') : undefined;
  const components = twoProviders ? { fake: {}, second: {} } : { fake: {} };
  const entries = Object.keys(components).map(component => ({ component }));
  fs.writeFileSync(path.join(root, '.zylos/components.json'), JSON.stringify(components));
  fs.writeFileSync(path.join(root, '.zylos/providers.json'), JSON.stringify({ stt: entries, tts: entries }));
  const dashboard = await listen(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (tickets.handle(req, res, url)) return;
    if (await handleSpeechRoutes(req, res, url, { auth, root })) return;
    res.writeHead(404); res.end();
  });
  dashboard.on('upgrade', (req, socket, head) => stream.upgrade(req, socket, head));
  const post = (route, options = {}) => fetch('http://127.0.0.1:' + dashboard.address().port + prefix + route,
    { method: 'POST', signal: AbortSignal.timeout(10_000), ...options });
  const ticket = async () => (await (await post('/stt/stream-ticket')).json()).ticket;
  const connect = value => connectObserverWebSocket({ host: '127.0.0.1', port: dashboard.address().port,
    path: prefix + '/stt/stream', headers: { 'Sec-WebSocket-Protocol': value ? 'zylos.stt.v1, ticket.' + value : 'zylos.stt.v1' } });
  function collect(ws) {
    clients.add(ws);
    const events = [];
    const waiters = [];
    ws.on('message', message => {
      const event = JSON.parse(message);
      events.push(event);
      for (const waiter of waiters.splice(0)) waiter();
    });
    ws.on('close', () => clients.delete(ws));
    ws.activate();
    return { events, wait: async (type, count = 1, code) => {
      while (events.filter(event => event.type === type && (code === undefined || event.code === code)).length < count) {
        assert.ok(!events.some(event => event.type === 'error'), JSON.stringify(events.at(-1)));
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('Missing ' + type)), 5000);
          waiters.push(() => { clearTimeout(timer); resolve(); });
        });
      }
    } };
  }
  return { post, ticket, connect, collect, calls: a.calls, a, b, setScope: value => { scope = value; } };
}

test('speech tickets require permission and same-origin cookie POST and are single use', { timeout: 15000 }, async t => {
  const f = await fixture(t);
  f.setScope('tts.use');
  assert.equal((await f.post('/stt/stream-ticket')).status, 403);
  f.setScope('stt.use');
  assert.equal((await f.post('/stt/stream-ticket', { headers: { 'x-fixture-cookie': '1', origin: 'https://other.test' } })).status, 403);
  await assert.rejects(f.connect(null), /403/);
  const ticket = await f.ticket();
  const ws = await f.connect(ticket);
  f.collect(ws);
  await assert.rejects(f.connect(ticket), /403/);
  ws.destroy();
  const revoked = await f.ticket();
  f.setScope('tts.use');
  await assert.rejects(f.connect(revoked), /403/);
});

test('batch STT commits bounded segments and emits ordered final text', { timeout: 15000 }, async t => {
  const f = await fixture(t);
  const ws = await f.connect(await f.ticket());
  const stream = f.collect(ws);
  ws.sendText(JSON.stringify(start));
  await stream.wait('ready');
  assert.equal(stream.events[0].effective.interim, false);
  ws.sendBinary(Buffer.alloc(32000));
  ws.sendBinary(Buffer.alloc(8));
  ws.sendText(JSON.stringify({ type: 'commit' }));
  ws.sendText(JSON.stringify({ type: 'end' }));
  await stream.wait('done');
  assert.deepEqual(stream.events.filter(event => event.type === 'final').map(event => event.seg), [0, 1]);
  assert.ok(stream.events.findIndex(event => event.code === 'segment_auto_committed') < stream.events.findIndex(event => event.type === 'final'));
  assert.equal(stream.events.at(-1).text, 'segmentsegment');
  assert.equal(f.calls[0].toString('ascii', 0, 4), 'RIFF');
});

test('native STT replaces interim text, drops late partials and orders finals', { timeout: 15000 }, async t => {
  const f = await fixture(t, { native: true });
  const ws = await f.connect(await f.ticket());
  const stream = f.collect(ws);
  ws.sendText(JSON.stringify(start));
  await stream.wait('ready');
  ws.sendText(JSON.stringify({ type: 'end' }));
  await stream.wait('done');
  assert.deepEqual(stream.events.filter(event => event.type === 'partial').map(event => event.text), ['earlier', 'corrected']);
  assert.deepEqual(stream.events.filter(event => event.type === 'final').map(event => event.seg), [0, 1]);
  assert.equal(stream.events.at(-1).text, 'firstsecond');
});

test('batch TTS streams matching PCM sentences and reports later format errors', { timeout: 15000 }, async t => {
  for (const mismatch of [false, true]) {
    const f = await fixture(t, { mismatch });
    const response = await f.post('/tts/synthesize', { headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'First. Second.', stream: true }) });
    assert.equal(response.status, 200);
    const events = (await response.text()).split('\n\n').filter(block => block.includes('event:')).map(block => {
      const type = block.match(/^event: (.+)$/m)[1];
      return { type, ...JSON.parse(block.match(/^data: (.+)$/m)[1]) };
    });
    assert.equal(events[0].type, 'start');
    assert.equal(events[0].format.rate, 16000);
    assert.equal(Buffer.from(events.find(event => event.type === 'audio').data, 'base64').length, 4);
    assert.deepEqual(events.filter(event => event.type === 'segment_end').map(event => event.text),
      mismatch ? ['First.'] : ['First.', ' Second.']);
    assert.equal(events.at(-1).type, mismatch ? 'error' : 'done');
    if (mismatch) assert.equal(events.at(-1).code, 'provider_error');
  }
});

test('batch TTS reads unknown-length WAV data to EOF and rejects other overruns', { timeout: 15000 }, async t => {
  for (const wavLength of [0xfffffffe, 0xffffffff]) {
    const f = await fixture(t, { wavLength });
    const response = await f.post('/tts/synthesize', { headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'First. Second.', stream: true }) });
    assert.equal(response.status, 200);
    const events = (await response.text()).split('\n\n').filter(block => block.includes('event:')).map(block => ({
      type: block.match(/^event: (.+)$/m)[1], ...JSON.parse(block.match(/^data: (.+)$/m)[1]),
    }));
    if (wavLength === 0xfffffffe) {
      assert.equal(events.at(-1).type, 'error');
      assert.equal(events.at(-1).code, 'provider_error');
      continue;
    }
    assert.deepEqual(events.map(event => event.type), ['start', 'audio', 'segment_end', 'audio', 'segment_end', 'done']);
    assert.deepEqual(events.filter(event => event.type === 'audio').map(event => ({
      seg: event.seg, pcm: [...Buffer.from(event.data, 'base64')],
    })), [
      { seg: 0, pcm: [1, 0, 2, 0] },
      { seg: 1, pcm: [1, 0, 2, 0] },
    ]);
  }
});

test('batch STT receives a full next segment during transcription', { timeout: 15000 }, async t => {
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  t.after(release);
  let firstStarted;
  const started = new Promise(resolve => { firstStarted = resolve; });
  const f = await fixture(t, { maxSeconds: 60, beforeTranscribe: async count => {
    if (count === 1) {
      firstStarted();
      await blocked;
    }
  } });
  const ws = await f.connect(await f.ticket());
  const stream = f.collect(ws);
  ws.sendText(JSON.stringify(start));
  await stream.wait('ready');
  async function sendSegment() {
    for (let offset = 0; offset < 60 * 32000; offset += 64000) {
      ws.sendBinary(Buffer.alloc(64000));
      await delay(1);
    }
  }
  await sendSegment();
  await stream.wait('warning', 1, 'segment_auto_committed');
  await Promise.race([started, delay(2000).then(() => { assert.fail('First transcription did not start'); })]);
  await sendSegment();
  await stream.wait('warning', 2, 'segment_auto_committed');
  assert.equal(f.calls.length, 1);
  assert.ok(!stream.events.some(event => event.type === 'error' || event.type === 'final'));
  release();
  ws.sendText(JSON.stringify({ type: 'end' }));
  await stream.wait('done');
  assert.deepEqual(stream.events.filter(event => event.type === 'final').map(event => event.seg), [0, 1]);
  assert.equal(stream.events.at(-1).text, 'segmentsegment');
  assert.ok(!stream.events.some(event => event.type === 'error'));
});

test('native TTS forwards PCM event data and provider errors', { timeout: 15000 }, async t => {
  for (const mismatch of [false, true]) {
    const f = await fixture(t, { nativeTts: true, mismatch });
    const response = await f.post('/tts/synthesize', { headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Hello.', stream: true }) });
    assert.equal(response.status, 200);
    const events = (await response.text()).split('\n\n').filter(block => block.includes('event:')).map(block => ({
      type: block.match(/^event: (.+)$/m)[1], ...JSON.parse(block.match(/^data: (.+)$/m)[1]),
    }));
    assert.deepEqual(events, [
      { type: 'start', format: start.format, provider: 'fake', warnings: [] },
      { type: 'audio', seg: 0, data: 'AQACAA==' },
      { type: 'segment_end', seg: 0, text: 'Hello.' },
      mismatch ? { type: 'error', code: 'provider_error', message: 'Upstream failed', recoverable: true } : { type: 'done' },
    ]);
  }
});

test('native speech streams select the default or B and forward only that provider’s options', { timeout: 15000 }, async t => {
  const f = await fixture(t, { native: true, nativeTts: true, twoProviders: true });
  const providerOptions = { fake: { voice_hint: 'a' }, second: { voice_hint: 'b' } };
  for (const component of ['fake', 'second']) {
    const named = component === 'second';
    const [selected, other] = named ? [f.b, f.a] : [f.a, f.b];
    const priorOtherReads = other.reads();
    const priorOtherStarts = other.starts.length;
    const priorOtherCalls = other.calls.length;
    const fields = { ...(named && { provider: component }), provider_options: providerOptions };
    const ws = await f.connect(await f.ticket());
    const stream = f.collect(ws);
    ws.sendText(JSON.stringify({ ...start, ...fields }));
    await stream.wait('ready');
    assert.equal(stream.events[0].provider, component);
    ws.sendText(JSON.stringify({ type: 'end' }));
    await stream.wait('done');
    assert.equal(selected.starts.length, 1);
    assert.equal(Object.hasOwn(selected.starts[0], 'provider'), false);
    assert.deepEqual(selected.starts[0].provider_options, providerOptions[component]);

    const response = await f.post('/tts/synthesize', { headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Hello.', stream: true, ...fields }) });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('X-Zylos-Provider'), component);
    const sse = await response.text();
    assert.equal(JSON.parse(sse.match(/^data: (.+)$/m)[1]).provider, component);
    assert.match(sse, /^event: done$/m);
    assert.equal(selected.calls.length, 1);
    assert.equal(Object.hasOwn(selected.calls[0], 'provider'), false);
    assert.deepEqual(selected.calls[0].provider_options, providerOptions[component]);
    assert.equal(other.reads(), priorOtherReads);
    assert.equal(other.starts.length, priorOtherStarts);
    assert.equal(other.calls.length, priorOtherCalls);
  }
});

test('speech streams reject invalid, unknown and unreachable providers before contacting the default', { timeout: 15000 }, async t => {
  const f = await fixture(t, { twoProviders: true });
  f.b.server.closeAllConnections();
  await new Promise(resolve => f.b.server.close(resolve));
  for (const [provider, status, code, recoverable] of [
    ['', 400, 'invalid_request', false],
    [null, 400, 'invalid_request', false],
    [1, 400, 'invalid_request', false],
    ['missing', 503, 'provider_not_configured', false],
    ['second', 502, 'provider_unreachable', true],
  ]) {
    const ws = await f.connect(await f.ticket());
    const stream = f.collect(ws);
    ws.sendText(JSON.stringify({ ...start, provider }));
    await stream.wait('error');
    const [event] = stream.events;
    assert.equal(event.code, code);
    assert.equal(event.recoverable, recoverable);
    if (status === 503) assert.ok(event.message.includes(provider));

    const response = await f.post('/tts/synthesize', { headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Hello.', stream: true, provider }) });
    assert.equal(response.status, status);
    const { error } = await response.json();
    assert.equal(error.code, code);
    assert.equal(error.recoverable, recoverable);
    if (status === 503) assert.ok(error.message.includes(provider));
  }
  assert.equal(f.a.reads(), 0);
  assert.equal(f.b.reads(), 0);
  assert.deepEqual(f.a.starts, []);
  assert.deepEqual(f.b.starts, []);
  assert.deepEqual(f.a.calls, []);
  assert.deepEqual(f.b.calls, []);
});
