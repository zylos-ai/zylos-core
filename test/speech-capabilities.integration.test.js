// Run under a dedicated test user with isolated HOME, ZYLOS_DIR, PM2_HOME,
// short TMPDIR and TZ=Asia/Singapore. No live service, database or tmux is used.
// Covers batch routing, permission projection, provider metadata and wire
// contracts. Run for changes to those boundaries; skip unrelated changes.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { handleSpeechRoutes } from '../skills/dashboard/src/lib/speech-routes.js';
import { handleDashboardCors } from '../skills/dashboard/src/lib/dashboard-cors.js';
import { apiKeyRequestDecision } from '../skills/dashboard/src/lib/api-key-scope.js';

const prefix = '/api/capabilities/v1';
const info = {
  protocol: 1,
  stt: { batch: true, input_formats: ['audio/wav', 'audio/ogg', 'audio/webm', 'audio/mp4', 'audio/mpeg'], languages: [], max_seconds: 30 },
  tts: { batch: true, output_formats: ['wav'], voices: [], max_chars: 4096, instructions: false },
};

async function listen(t, handler) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  return server;
}

async function fixture(t) {
  for (const variable of ['HOME', 'ZYLOS_DIR', 'PM2_HOME', 'TMPDIR']) {
    assert.ok(process.env[variable] && !process.env[variable].startsWith(os.userInfo().homedir + path.sep),
      variable + ' must be isolated');
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'speech-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.zylos'), { recursive: true });
  fs.writeFileSync(path.join(root, '.zylos/components.json'), JSON.stringify({ a: {}, b: {} }));
  fs.writeFileSync(path.join(root, '.env'), 'DASHBOARD_MAX_UPLOAD_MB=1\n');
  async function fake(component) {
    const metadata = component === 'a' ? info : { ...info, tts: { ...info.tts, max_chars: 500 } };
    let reads = 0;
    const calls = [];
    let mode = 'ok';
    const server = await listen(t, async (req, res) => {
      if (req.url === '/v1/info') {
        reads++;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(metadata));
        return;
      }
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      calls.push({ url: req.url, headers: req.headers, body: Buffer.concat(chunks) });
      if (mode === 'rate') {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'rate_limited', message: 'rate limit', recoverable: true } }));
      } else if (mode === 'malformed') {
        res.end('{}');
      } else if (req.url.startsWith('/v1/stt/transcribe')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ text: 'hello', warnings: [] }));
      } else {
        res.writeHead(200, { 'Content-Type': 'audio/wav', 'X-Zylos-Warnings': '[{"code":"unsupported_option","field":"instructions"}]' });
        res.end('audio bytes');
      }
    });
    const directory = path.join(root, '.claude/skills', component);
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, 'SKILL.md'),
      '---\nname: ' + component + '\nprovides:\n  protocol: 1\n  target: 127.0.0.1:' + server.address().port + '\n  capabilities: [stt, tts]\n---\n');
    return { server, calls, reads: () => reads, mode: value => { mode = value; } };
  }
  const a = await fake('a');
  const b = await fake('b');
  const registry = path.join(root, '.zylos/providers.json');
  const entries = [{ component: 'a' }, { component: 'b' }];
  fs.writeFileSync(registry, JSON.stringify({ stt: entries, tts: entries }));
  const auth = { resolveAuthContext: req => ({ scope: req.headers['x-fixture-scope'] }) };
  const dashboard = await listen(t, async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (handleDashboardCors(req, res, url)) return;
    if (!apiKeyRequestDecision(auth.resolveAuthContext(req).scope, req.method, url.pathname).allowed) {
      res.writeHead(403); res.end(); return;
    }
    if (!await handleSpeechRoutes(req, res, url, { auth, root })) { res.writeHead(404); res.end(); }
  });
  const request = (suffix = '', options = {}, scope = 'stt.use,tts.use') => fetch(
    'http://127.0.0.1:' + dashboard.address().port + prefix + suffix, {
      ...options, signal: AbortSignal.timeout(10_000),
      headers: { authorization: 'Bearer fixture', cookie: 'fixture=1', 'x-fixture-scope': scope, ...options.headers },
    });
  return { request, registry, a, b };
}

test('discovery projects caller permissions and shares the provider info cache', async t => {
  const f = await fixture(t);
  const res = await f.request('', {}, 'stt.use');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('X-Zylos-Provider'), null);
  const body = await res.json();
  assert.deepEqual(Object.keys(body), ['stt']);
  assert.equal(body.stt.available, true);
  assert.equal(body.stt.timestamps, 'unknown');
  assert.ok(body.stt.input_formats.includes('audio/pcm;rate=16000'));
  assert.deepEqual(body.stt.stream, { native: false, interim: false, endpointing: 'client' });
  const tts = await f.request('', {}, 'tts.use');
  assert.equal(tts.status, 200);
  assert.deepEqual((await tts.json()).tts.stream, { native: false });
  assert.equal(f.a.reads(), 1);
  assert.equal(f.b.reads(), 1);
  assert.equal((await f.request('/tts/synthesize', { method: 'POST' }, 'stt.use')).status, 403);
});

test('batch calls wrap PCM, strip credentials and forward only selected options and warnings', async t => {
  const f = await fixture(t);
  const options = { a: { model_hint: 1 }, other: { secret: 'fixture' } };
  const stt = await f.request('/stt/transcribe?' + new URLSearchParams({ provider_options: JSON.stringify(options) }), {
    method: 'POST', headers: { 'Content-Type': 'audio/pcm;rate=16000' }, body: Buffer.alloc(8),
  });
  assert.equal(stt.status, 200);
  assert.equal(stt.headers.get('X-Zylos-Provider'), 'a');
  assert.equal(stt.headers.get('Access-Control-Expose-Headers'), 'X-Zylos-Provider, X-Zylos-Warnings');
  assert.deepEqual(await stt.json(), { text: 'hello', provider: 'a', warnings: [] });
  const received = f.a.calls.at(-1);
  assert.equal(received.headers.authorization, undefined);
  assert.equal(received.headers.cookie, undefined);
  assert.equal(received.headers['content-type'], 'audio/wav');
  assert.equal(received.body.toString('ascii', 0, 4), 'RIFF');
  assert.equal(received.body.readUInt32LE(24), 16000);
  assert.deepEqual(JSON.parse(new URL(received.url, 'http://localhost').searchParams.get('provider_options')), options.a);
  const tts = await f.request('/tts/synthesize', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'hello', instructions: 'fixture', provider_options: options }),
  });
  assert.equal(tts.status, 200);
  assert.equal(await tts.text(), 'audio bytes');
  assert.deepEqual(JSON.parse(tts.headers.get('X-Zylos-Warnings')), [{ code: 'unsupported_option', field: 'instructions' }]);
  const forwarded = JSON.parse(f.a.calls.at(-1).body);
  assert.deepEqual(forwarded.provider_options, options.a);
  assert.equal(forwarded.instructions, undefined);
});

test('browser audio MIME parameters are accepted and PCM must be 16 kHz', async t => {
  const f = await fixture(t);
  const response = await f.request('/stt/transcribe', {
    method: 'POST', headers: { 'Content-Type': 'audio/webm;codecs=opus' }, body: Buffer.alloc(8),
  });
  assert.equal(response.status, 200);
  assert.equal(f.a.calls.at(-1).headers['content-type'], 'audio/webm');
  const wrongRate = await f.request('/stt/transcribe', {
    method: 'POST', headers: { 'Content-Type': 'audio/pcm;rate=48000' }, body: Buffer.alloc(8),
  });
  assert.equal(wrongRate.status, 415);
});

test('batch errors distinguish bad requests, limits, provider failures and absent providers', async t => {
  const f = await fixture(t);
  const synthesize = body => f.request('/tts/synthesize', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const check = async (response, status, code, provider) => {
    assert.equal(response.status, status);
    assert.equal((await response.json()).error.code, code);
    assert.equal(response.headers.get('X-Zylos-Provider'), provider);
  };
  await check(await synthesize({ text: 'x', provider_options: { a: [] } }), 400, 'invalid_request', null);
  await check(await synthesize({ text: 'x'.repeat(4097) }), 413, 'input_too_long', null);
  await check(await f.request('/stt/transcribe', { method: 'POST', headers: { 'Content-Type': 'audio/wav' },
    body: Buffer.alloc(1048577) }), 413, 'input_too_long', null);
  await check(await synthesize({ text: 'x', format: 'mp3' }), 415, 'unsupported_format', 'a');
  f.a.mode('rate');
  await check(await synthesize({ text: 'x' }), 429, 'rate_limited', 'a');
  f.a.mode('malformed');
  await check(await synthesize({ text: 'x' }), 502, 'provider_error', 'a');
  fs.writeFileSync(f.registry, '{}');
  await check(await synthesize({ text: 'x' }), 503, 'provider_not_configured', null);
  const discovery = await f.request();
  const unavailable = { available: false, reason: 'provider_not_configured', providers: [] };
  assert.deepEqual(await discovery.json(), { stt: unavailable, tts: unavailable });
});

test('a stopped default provider is reported without making an upstream call', async t => {
  const f = await fixture(t);
  f.a.server.closeAllConnections();
  await new Promise(resolve => f.a.server.close(resolve));
  const discovery = await f.request('', {}, 'tts.use');
  assert.equal(discovery.status, 200);
  assert.deepEqual(await discovery.json(), {
    tts: { available: false, provider: 'a', reason: 'provider_unreachable', providers: [
      { available: false, provider: 'a', reason: 'provider_unreachable', default: true },
      { ...ttsDescription('b', 500), default: false },
    ] },
  });
  const response = await f.request('/tts/synthesize', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"text":"hello"}',
  });
  assert.equal(response.status, 502);
  assert.equal(response.headers.get('X-Zylos-Provider'), 'a');
  assert.equal((await response.json()).error.code, 'provider_unreachable');
});

function ttsDescription(provider, maxChars = 4096) {
  return { available: true, provider, batch: true, output_formats: ['wav'], voices: [],
    max_chars: maxChars, instructions: false, stream: { native: false } };
}

test('discovery describes both TTS providers and preserves the default fields when B is offline', async t => {
  const f = await fixture(t);
  const read = async () => {
    const response = await f.request('', {}, 'tts.use');
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.deepEqual(Object.keys(body), ['tts']);
    return body.tts;
  };
  // Isolate the failure from the first read's successful info cache.
  const offline = await fixture(t);
  offline.b.server.closeAllConnections();
  await new Promise(resolve => offline.b.server.close(resolve));
  assert.deepEqual(await read(), { ...ttsDescription('a'), providers: [
    { ...ttsDescription('a'), default: true }, { ...ttsDescription('b', 500), default: false },
  ] });
  assert.deepEqual(await (await offline.request('', {}, 'tts.use')).json(), {
    tts: { ...ttsDescription('a'), providers: [
      { ...ttsDescription('a'), default: true },
      { available: false, provider: 'b', reason: 'provider_unreachable', default: false },
    ] },
  });
  assert.equal(offline.a.calls.length, 0);
  assert.equal(offline.b.calls.length, 0);
});

const postStt = (f, query) => f.request('/stt/transcribe?' + new URLSearchParams(query), {
  method: 'POST', headers: { 'Content-Type': 'audio/wav' }, body: Buffer.alloc(8),
});
const postTts = (f, fields) => f.request('/tts/synthesize', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'hello', ...fields }),
});

test('batch requests use the default when omitted and route named requests only to B', async t => {
  const f = await fixture(t);
  const options = { a: { hint: 'first' }, b: { hint: 'second' } };
  for (const component of ['a', 'b']) {
    const selection = component === 'b' ? { provider: 'b' } : {};
    const other = component === 'a' ? f.b : f.a;
    const priorOtherCalls = other.calls.length;
    const priorOtherReads = other.reads();
    const stt = await postStt(f, { ...selection, provider_options: JSON.stringify(options) });
    assert.equal(stt.status, 200);
    assert.equal(stt.headers.get('X-Zylos-Provider'), component);
    assert.equal((await stt.json()).provider, component);
    const query = new URL(f[component].calls[0].url, 'http://localhost').searchParams;
    assert.equal(query.has('provider'), false);
    assert.deepEqual(JSON.parse(query.get('provider_options')), options[component]);

    const tts = await postTts(f, { ...selection, provider_options: options });
    assert.equal(tts.status, 200);
    assert.equal(tts.headers.get('X-Zylos-Provider'), component);
    assert.equal(await tts.text(), 'audio bytes');
    assert.equal(f[component].calls.length, 2);
    const body = JSON.parse(f[component].calls[1].body);
    assert.equal(Object.hasOwn(body, 'provider'), false);
    assert.deepEqual(body.provider_options, options[component]);
    assert.equal(other.calls.length, priorOtherCalls);
    assert.equal(other.reads(), priorOtherReads);
  }
});

test('batch selection rejects invalid and unregistered providers without reading provider info', async t => {
  const f = await fixture(t);
  fs.writeFileSync(f.registry, JSON.stringify({
    stt: [{ component: 'a' }, { component: 'removed' }], tts: [{ component: 'a' }, { component: 'b' }],
  }));
  for (const provider of ['missing', 'removed', 'b']) {
    const res = await postStt(f, { provider });
    assert.equal(res.status, 503);
    const { error } = await res.json();
    assert.equal(error.code, 'provider_not_configured');
    assert.equal(error.recoverable, false);
    assert.ok(error.message.includes(provider));
  }
  const unknownTts = await postTts(f, { provider: 'missing' });
  assert.equal(unknownTts.status, 503);
  assert.deepEqual((await unknownTts.json()).error, {
    code: 'provider_not_configured', message: 'Provider is not configured: missing', recoverable: false,
  });
  for (const res of [await postStt(f, { provider: '' }),
    ...await Promise.all(['', null, 1, false, {}, []].map(provider => postTts(f, { provider })))]) {
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, 'invalid_request');
  }
  assert.deepEqual([f.a.reads(), f.b.reads(), f.a.calls.length, f.b.calls.length], [0, 0, 0, 0]);
});

test('batch requests to an unreachable B never call the default', async t => {
  const f = await fixture(t);
  f.b.server.closeAllConnections();
  await new Promise(resolve => f.b.server.close(resolve));
  for (const res of [await postStt(f, { provider: 'b' }), await postTts(f, { provider: 'b' })]) {
    assert.equal(res.status, 502);
    assert.equal(res.headers.get('X-Zylos-Provider'), 'b');
    assert.equal((await res.json()).error.code, 'provider_unreachable');
  }
  assert.equal(f.a.reads(), 0);
  assert.deepEqual(f.a.calls, []);
});
