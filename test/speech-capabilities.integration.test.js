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

async function fixture(t, timestamps) {
  for (const variable of ['HOME', 'ZYLOS_DIR', 'PM2_HOME', 'TMPDIR']) {
    assert.ok(process.env[variable] && !process.env[variable].startsWith(os.userInfo().homedir + path.sep),
      variable + ' must be isolated');
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'speech-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.zylos'), { recursive: true });
  fs.mkdirSync(path.join(root, '.claude/skills/a'), { recursive: true });
  fs.writeFileSync(path.join(root, '.zylos/components.json'), JSON.stringify({ a: {} }));
  fs.writeFileSync(path.join(root, '.env'), 'DASHBOARD_MAX_UPLOAD_MB=1\n');
  let reads = 0;
  let last;
  let mode = 'ok';
  const provider = await listen(t, async (req, res) => {
    if (req.url === '/v1/info') {
      reads++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ...info, stt: { ...info.stt, timestamps } }));
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    last = { url: req.url, headers: req.headers, body: Buffer.concat(chunks) };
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
  fs.writeFileSync(path.join(root, '.claude/skills/a/SKILL.md'),
    '---\nname: a\nprovides:\n  protocol: 1\n  target: 127.0.0.1:' + provider.address().port + '\n  capabilities: [stt, tts]\n---\n');
  const registry = path.join(root, '.zylos/providers.json');
  fs.writeFileSync(registry, JSON.stringify({ stt: [{ component: 'a' }], tts: [{ component: 'a' }] }));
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
  return { request, registry, reads: () => reads, last: () => last, mode: value => { mode = value; }, provider };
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
  assert.equal(body.stt.stream, undefined);
  assert.equal((await f.request('', {}, 'tts.use')).status, 200);
  assert.equal(f.reads(), 1);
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
  const received = f.last();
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
  const forwarded = JSON.parse(f.last().body);
  assert.deepEqual(forwarded.provider_options, options.a);
  assert.equal(forwarded.instructions, undefined);
});

test('browser audio MIME parameters are accepted and false timestamps do not warn', async t => {
  const f = await fixture(t, false);
  const response = await f.request('/stt/transcribe?timestamps=false', {
    method: 'POST', headers: { 'Content-Type': 'audio/webm;codecs=opus' }, body: Buffer.alloc(8),
  });
  assert.equal(response.status, 200);
  assert.equal(f.last().headers['content-type'], 'audio/webm');
  assert.deepEqual((await response.json()).warnings, []);
  const requested = await f.request('/stt/transcribe?timestamps=true', {
    method: 'POST', headers: { 'Content-Type': 'audio/webm' }, body: Buffer.alloc(8),
  });
  assert.deepEqual((await requested.json()).warnings, [{ code: 'unsupported_option', field: 'timestamps' }]);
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
  f.mode('rate');
  await check(await synthesize({ text: 'x' }), 429, 'rate_limited', 'a');
  f.mode('malformed');
  await check(await synthesize({ text: 'x' }), 502, 'provider_error', 'a');
  fs.writeFileSync(f.registry, '{}');
  await check(await synthesize({ text: 'x' }), 503, 'provider_not_configured', null);
  const discovery = await f.request();
  assert.equal((await discovery.json()).stt.reason, 'provider_not_configured');
});

test('a stopped default provider is reported without making an upstream call', async t => {
  const f = await fixture(t);
  f.provider.closeAllConnections();
  await new Promise(resolve => f.provider.close(resolve));
  const discovery = await f.request('', {}, 'tts.use');
  assert.equal(discovery.status, 200);
  assert.deepEqual(await discovery.json(), {
    tts: { available: false, provider: 'a', reason: 'provider_unreachable' },
  });
  const response = await f.request('/tts/synthesize', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"text":"hello"}',
  });
  assert.equal(response.status, 502);
  assert.equal(response.headers.get('X-Zylos-Provider'), 'a');
  assert.equal((await response.json()).error.code, 'provider_unreachable');
});
