// Run under a dedicated test user with isolated HOME, ZYLOS_DIR, PM2_HOME,
// short TMPDIR and TZ=Asia/Singapore. Uses ephemeral loopback servers and a
// fixture-owned provider registry. PM2, tmux and databases are not started.
// Run for changes to infer-routes.js, infer-limiter.js, capability-provider.js, component quota
// projection, or inference metadata in provider-info.js.
// Skip for changes unrelated to these inference routing and provider boundaries.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { hostComponentGrants } from '../cli/lib/sandbox/host-component.js';
import { readComponentProfile } from '../cli/lib/sandbox/profile.js';
import { AuthGate } from '../skills/dashboard/src/lib/auth.js';
import { attachComponent } from '../skills/dashboard/src/lib/component-context.js';
import { createInferLimiter } from '../skills/dashboard/src/lib/infer-limiter.js';
import { defaultProfile } from '../skills/dashboard/public/js/wb/sandbox-profile.js';
import { handleInferRoutes } from '../skills/dashboard/src/lib/infer-routes.js';
import { handleSpeechRoutes } from '../skills/dashboard/src/lib/speech-routes.js';

const prefix = '/api/capabilities/v1';
const images = [{ role: 'user', content: [{ type: 'image_base64', media_type: 'image/png', data: 'aW1hZ2U=' }] }];
const profiles = [
  { name: 'vision', vision: true, latency: 'fast' },
  { name: 'text', vision: false, latency: 'standard' },
];

async function listen(t, handler) {
  const server = http.createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch(error => res.destroy(error));
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  });
  return server.address().port;
}

async function fixture(t, { quotaNow } = {}) {
  for (const key of ['HOME', 'ZYLOS_DIR', 'PM2_HOME', 'TMPDIR']) {
    const value = process.env[key];
    const liveHome = os.userInfo().homedir;
    assert.ok(value && value !== liveHome && !value.startsWith(liveHome + path.sep), key + ' must be isolated');
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'infer-'));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  fs.mkdirSync(path.join(root, '.zylos'), { recursive: true });
  let calls = 0;
  let infoReads = 0;
  let forwarded;
  const installed = {};
  const entries = [];
  async function register(component, respond, availableProfiles = profiles, infoStatus = 200) {
    const port = await listen(t, async (req, res) => {
      if (req.url === '/v1/info') {
        infoReads++;
        res.writeHead(infoStatus);
        res.end(JSON.stringify({ protocol: 1, infer: { batch: true, profiles: availableProfiles } }));
        return;
      }
      if (req.method !== 'POST' || req.url !== '/v1/infer') {
        res.writeHead(404).end();
        return;
      }
      calls++;
      req.setEncoding('utf8');
      let raw = '';
      for await (const chunk of req) {
        raw += chunk;
        if (raw.length > 8 * 1024 * 1024) throw new Error('Fixture request exceeded its limit');
      }
      forwarded = JSON.parse(raw);
      if (respond) respond(res);
      else res.end(JSON.stringify({ ok: true, text: '{"answer":42}', backend: component,
        usage: { input_tokens: 12, output_tokens: 6 } }));
    });
    const directory = path.join(root, '.claude/skills', component);
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, 'SKILL.md'),
      '---\nname: ' + component + '\nprovides:\n  protocol: 1\n  target: 127.0.0.1:' + port +
      '\n  capabilities: [infer]\n---\n');
    installed[component] = {};
    entries.push({ component });
    fs.writeFileSync(path.join(root, '.zylos/components.json'), JSON.stringify(installed));
    fs.writeFileSync(path.join(root, '.zylos/providers.json'), JSON.stringify({ infer: entries }));
  }

  let acquired = 0;
  let released = 0;
  let onRelease;
  const quota = quotaNow && createInferLimiter({ now: quotaNow });
  const limiter = {
    acquire(caller) {
      const lease = quota?.acquire(caller);
      acquired++;
      return { release() { lease?.release(); released++; onRelease?.(); } };
    },
  };
  const gate = new AuthGate({});
  const auth = { resolveAuthContext: req => gate.resolveAuthContext(req) ??
    { scope: req.headers['x-fixture-scope'], principalId: 'fixture-api-key' } };
  const skillDir = path.join(root, '.claude/skills/consumer');
  const profileDir = path.join(root, 'sandbox/profiles/components');
  function declareQuota(requested) {
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), `---
name: consumer
sandbox:
  dashboard_api:
    - action: infer.use
      quota: ${JSON.stringify(requested)}
---
`);
  }
  function approveQuota(quota) {
    fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    const profile = { ...defaultProfile('consumer'), dashboardApi: [{ action: 'infer.use', ...(quota && { quota }) }] };
    fs.writeFileSync(path.join(profileDir, 'consumer.json'), JSON.stringify(profile), { mode: 0o600 });
  }
  function readConsumerGrants() {
    let profile;
    try { profile = readComponentProfile(root, 'consumer'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    return hostComponentGrants({ name: 'consumer', skillDir, profile }, { root }).dashboardApi;
  }
  const dashboard = await listen(t, async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (req.headers['x-fixture-component']) attachComponent(req, 'consumer', readConsumerGrants(), readConsumerGrants);
    const options = { auth, root, limiter };
    if (await handleInferRoutes(req, res, url, options)) return;
    if (await handleSpeechRoutes(req, res, url, options)) return;
    res.writeHead(404).end();
  });
  const request = (suffix, options, scope = 'infer.use', component = false) => fetch('http://127.0.0.1:' + dashboard + prefix + suffix, {
    ...options,
    headers: { 'x-fixture-scope': scope, ...(component && { 'x-fixture-component': 'consumer' }) },
    signal: options.signal ?? AbortSignal.timeout(5_000),
  });
  return {
    register, declareQuota, approveQuota, calls: () => calls, infoReads: () => infoReads, forwarded: () => forwarded,
    leaseCounts: () => [acquired, released],
    waitForRelease: () => new Promise(resolve => { onRelease = resolve; }),
    discover: (scope = 'infer.use') => request('', {}, scope),
    infer: (body, { scope, signal, component } = {}) =>
      request('/infer', { method: 'POST', body: JSON.stringify(body), signal }, scope, component),
  };
}

async function expectError(response, status, code) {
  assert.equal(response.status, status);
  assert.equal((await response.json()).error.code, code);
}

test('inference permission and request validation run before contacting providers', async t => {
  const f = await fixture(t);
  await f.register('primary');
  await expectError(await f.infer({ profile: 'vision' }, { scope: 'tts.use' }), 403, 'insufficient_scope');
  await expectError(await f.infer({ profile: 'vision', timeout_ms: 60001 }), 400, 'invalid_request');
  await expectError(await f.infer({ profile: 'vision', messages: [
    { role: 'user', content: [{ type: 'image_base64', media_type: 'image/gif', data: 'Z2lm' }] },
  ] }), 400, 'invalid_request');
  assert.equal(f.infoReads(), 0);
  assert.equal(f.calls(), 0);
  assert.deepEqual(f.leaseCounts(), [0, 0]);
});

test('discovery projects permissions and reports unconfigured and conflicting profiles', async t => {
  const f = await fixture(t);
  const stt = { available: false, reason: 'provider_not_configured' };
  const tts = { ...stt };
  const infer = { ...stt };
  assert.deepEqual(await (await f.discover('stt.use,tts.use,infer.use')).json(), { stt, tts, infer });
  assert.deepEqual(await (await f.discover('stt.use,tts.use')).json(), { stt, tts });
  await expectError(await f.infer({ profile: 'vision' }), 503, 'provider_not_configured');
  await f.register('primary');
  await f.register('secondary', undefined, [profiles[0]]);
  const advertised = (await (await f.discover()).json()).infer;
  assert.deepEqual(advertised, { available: true, profiles: [
    { ...profiles[0], provider: 'primary' }, { ...profiles[1], provider: 'primary' },
    { ...profiles[0], provider: 'secondary', available: false, reason: 'name_conflict' },
  ] });
  await expectError(await f.infer({ profile: 'nope' }), 404, 'profile_not_found');
  await expectError(await f.infer({ profile: 'text', messages: images }), 400, 'invalid_request');
  assert.equal(f.calls(), 0);
});

test('an unresolved profile is retryable when provider metadata is incomplete', async t => {
  const f = await fixture(t);
  await f.register('primary', undefined, [profiles[1]]);
  await f.register('secondary', undefined, [profiles[0]], 500);
  const response = await f.infer({ profile: 'vision' });
  assert.equal(response.status, 502);
  const { error } = await response.json();
  assert.equal(error.code, 'provider_unreachable');
  assert.equal(error.recoverable, true);
  assert.equal(f.infoReads(), 2);
  assert.equal(f.calls(), 0);
  assert.deepEqual(f.leaseCounts(), [0, 0]);
});

// Run when inference profile metadata validation or error mapping changes.
test('inference rejects provider metadata with a non-boolean vision flag', async t => {
  const f = await fixture(t);
  await f.register('primary', undefined, [{ ...profiles[0], vision: 'yes' }]);
  await expectError(await f.infer({ profile: 'vision', messages: images }), 502, 'provider_unreachable');
  assert.equal(f.calls(), 0);
  assert.deepEqual(f.leaseCounts(), [0, 0]);
});

test('vision requests use the first provider and return measured latency and parsed output', async t => {
  const f = await fixture(t);
  await f.register('primary');
  await f.register('secondary');
  const request = { profile: 'vision', messages: images, response_format: 'json' };
  const before = Date.now();
  const response = await f.infer(request);
  assert.equal(response.status, 200);
  const { latency_ms, ...body } = await response.json();
  assert.ok(Number.isFinite(latency_ms) && latency_ms >= 0);
  assert.deepEqual(body, { ok: true, text: '{"answer":42}', json: { answer: 42 }, backend: 'primary',
    usage: { input_tokens: 12, output_tokens: 6 } });
  const { deadline_ms, ...forwarded } = f.forwarded();
  assert.ok(deadline_ms >= before + 15000 && deadline_ms <= Date.now() + 15000);
  assert.deepEqual(forwarded, { ...request, timeout_ms: 15000 });
  assert.deepEqual(f.leaseCounts(), [1, 1]);
});

test('unknown provider errors and malformed JSON output use the documented codes', async t => {
  const f = await fixture(t);
  await f.register('primary', res => {
    res.writeHead(502).end(JSON.stringify({ error: { code: 'vendor_specific', message: 'hidden', recoverable: true } }));
  }, [profiles[0]]);
  await f.register('secondary', res => res.end(JSON.stringify({
    ok: true, text: 'not JSON', backend: 'secondary', usage: { input_tokens: 1, output_tokens: 1 },
  })), [profiles[1]]);
  await expectError(await f.infer({ profile: 'vision' }), 502, 'provider_error');
  await expectError(await f.infer({ profile: 'text', response_format: 'json' }), 502, 'output_not_json');
  assert.deepEqual(f.leaseCounts(), [2, 2]);
});

// Run when the shared provider transport validates or maps upstream errors.
test('inference normalizes a provider error when its HTTP status disagrees with its code', async t => {
  const f = await fixture(t);
  await f.register('primary', res => {
    res.writeHead(500).end(JSON.stringify({
      error: { code: 'rate_limited', message: 'Too many requests', recoverable: true },
    }));
  });
  await expectError(await f.infer({ profile: 'vision' }), 502, 'provider_error');
  assert.equal(f.calls(), 1);
  assert.deepEqual(f.leaseCounts(), [1, 1]);
});

test('timeouts and client disconnects close upstream inference and release the lease', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  let observe;
  await f.register('primary', res => {
    observe(new Promise(resolve => res.once('close', resolve)));
  });
  const opening = () => new Promise(resolve => { observe = closed => resolve({ closed }); });
  const timeoutOpened = opening();
  await expectError(await f.infer({ profile: 'vision', timeout_ms: 200 }), 504, 'provider_timeout');
  const { closed: timedOut } = await timeoutOpened;
  await timedOut;
  assert.deepEqual(f.leaseCounts(), [1, 1]);

  const release = f.waitForRelease();
  const controller = new AbortController();
  const clientOpened = opening();
  const client = f.infer({ profile: 'vision' }, { signal: controller.signal });
  const { closed } = await clientOpened;
  controller.abort();
  await assert.rejects(client, { name: 'AbortError' });
  await Promise.all([closed, release]);
  assert.deepEqual(f.leaseCounts(), [2, 2]);
});

async function inferOk(f, options) {
  const response = await f.infer({ profile: 'text' }, options);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).ok, true);
}

async function expectRateLimit(response, retryAfter) {
  assert.equal(response.headers.get('retry-after'), String(retryAfter));
  await expectError(response, 429, 'rate_limited');
}

test('inference returns the default RPM retry time and allows a request after expiration', { timeout: 10_000 }, async t => {
  let time = 1000;
  const f = await fixture(t, { quotaNow: () => time });
  await f.register('primary');
  await inferOk(f);
  time += 1250;
  for (let n = 1; n < 30; n++) await inferOk(f);
  await expectRateLimit(await f.infer({ profile: 'text' }), 59);
  assert.equal(f.calls(), 30);
  time += 58_750;
  await inferOk(f);
  assert.equal(f.calls(), 31);
});

test('inference uses the default RPM for a host component with only a declaration', { timeout: 10_000 }, async t => {
  const f = await fixture(t, { quotaNow: () => 1000 });
  f.declareQuota({ rpm: 60, concurrency: 2 });
  await f.register('primary');
  const caller = { component: true };
  for (let n = 0; n < 30; n++) await inferOk(f, caller);
  await expectRateLimit(await f.infer({ profile: 'text' }, caller), 60);
  assert.equal(f.calls(), 30);
});

test('inference applies saved approval to the next request of the same caller', { timeout: 10_000 }, async t => {
  const f = await fixture(t, { quotaNow: () => 1000 });
  f.declareQuota({ rpm: 60, concurrency: 2 });
  await f.register('primary');
  const caller = { component: true };
  for (let n = 0; n < 30; n++) await inferOk(f, caller);
  await expectRateLimit(await f.infer({ profile: 'text' }, caller), 60);
  f.approveQuota({ rpm: 60, concurrency: 2 });
  for (let n = 30; n < 60; n++) await inferOk(f, caller);
  await expectRateLimit(await f.infer({ profile: 'text' }, caller), 60);
  assert.equal(f.calls(), 60);
  await inferOk(f); // An API key principal still has its own empty window.
});

for (const outcome of ['success', 'provider error', 'timeout', 'disconnect']) {
  test('inference reopens a concurrent slot after ' + outcome, { timeout: 10_000 }, async t => {
    const f = await fixture(t, { quotaNow: () => 1000 });
    let opened;
    await f.register('primary', res => opened(res));
    function start(options, body = {}) {
      const ready = new Promise(resolve => { opened = resolve; });
      const response = f.infer({ profile: 'text', ...body }, options);
      return { ready, response };
    }
    const controller = new AbortController();
    const held = start();
    const heldProvider = await held.ready;
    const release = f.waitForRelease();
    const ending = start({ signal: outcome === 'disconnect' ? controller.signal : undefined },
      outcome === 'timeout' ? { timeout_ms: 1500 } : {});
    const endingProvider = await ending.ready;
    const finish = res => res.end(JSON.stringify({
      ok: true, text: 'ok', backend: 'primary', usage: { input_tokens: 12, output_tokens: 6 },
    }));
    async function expectSuccess(response) {
      const body = await response.json();
      assert.equal(response.status, 200, JSON.stringify(body));
      assert.equal(body.ok, true);
    }
    await expectRateLimit(await f.infer({ profile: 'text' }), 1);
    assert.equal(f.calls(), 2);
    if (outcome === 'success') {
      finish(endingProvider);
      await expectSuccess(await ending.response);
    } else if (outcome === 'provider error') {
      endingProvider.writeHead(502).end(JSON.stringify({
        error: { code: 'provider_error', message: 'Inference failed', recoverable: true },
      }));
      await expectError(await ending.response, 502, 'provider_error');
    } else if (outcome === 'timeout') {
      await expectError(await ending.response, 504, 'provider_timeout');
    } else {
      controller.abort();
      await assert.rejects(ending.response, { name: 'AbortError' });
    }
    await release;
    const admitted = start();
    finish(await admitted.ready);
    await expectSuccess(await admitted.response);
    assert.equal(f.calls(), 3);
    finish(heldProvider);
    await expectSuccess(await held.response);
  });
}

test('inference reports the retry time after restoring a lower quota', { timeout: 10_000 }, async t => {
  let time = 1000;
  const f = await fixture(t, { quotaNow: () => time });
  f.approveQuota({ rpm: 60, concurrency: 2 });
  await f.register('primary');
  const caller = { component: true };
  for (let n = 0; n < 60; n++) {
    await inferOk(f, caller);
    time += 500;
  }
  f.approveQuota();
  await expectRateLimit(await f.infer({ profile: 'text' }, caller), 45);
  time += 44_000;
  await expectRateLimit(await f.infer({ profile: 'text' }, caller), 1);
  time += 1000;
  await inferOk(f, caller);
  assert.equal(f.calls(), 61);
});
