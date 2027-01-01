// Run under a dedicated test user with isolated HOME, ZYLOS_DIR, PM2_HOME,
// short TMPDIR and TZ=Asia/Singapore. Uses ephemeral loopback servers and a
// fixture-owned provider registry. PM2, tmux and databases are not started.
// Covers inference routing, provider boundaries, and runtime inference ledger writes.
// Run for changes to infer-routes.js, infer-limiter.js, capability-provider.js, component quota
// projection, inference metadata in provider-info.js, infer-runtime.js,
// model-call-usage.js, or runtime adapters' infer decode or localSignIn.
// Skip for changes unrelated to these routing, provider, and accounting boundaries.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { hostComponentGrants } from '../cli/lib/sandbox/host-component.js';
import { readComponentProfile } from '../cli/lib/sandbox/profile.js';
import { appendCallUsage } from '../cli/lib/model-call-usage.js';
import { legacyRunDir, RUN_FILES } from '../cli/lib/session-group-paths.js';
import { AuthGate } from '../skills/dashboard/src/lib/auth.js';
import { attachComponent } from '../skills/dashboard/src/lib/component-context.js';
import { createInferLimiter } from '../skills/dashboard/src/lib/infer-limiter.js';
import { defaultProfile } from '../skills/dashboard/public/js/wb/sandbox-profile.js';
import { ProviderError } from '../skills/dashboard/src/lib/capability-provider.js';
import { createRuntimeInfer } from '../skills/dashboard/src/lib/infer-runtime.js';
import { handleInferRoutes } from '../skills/dashboard/src/lib/infer-routes.js';
import { handleSpeechRoutes } from '../skills/dashboard/src/lib/speech-routes.js';

const prefix = '/api/capabilities/v1';
const images = [{ role: 'user', content: [{ type: 'image_base64', media_type: 'image/png', data: 'aW1hZ2U=' }] }];
const profiles = [
  { name: 'vision', vision: true },
  { name: 'text', vision: false },
];

const unavailableCore = { id: 'core', available: false, reason: 'no_runtime_available', runtimes: [], models: [] };
const advertisedModels = items => items.map(({ name, vision }) => ({ id: name, vision, efforts: [] }));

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

async function fixture(t, { quotaNow, runtimeOptions, onAcquire, onReleaseLease } = {}) {
  for (const key of ['HOME', 'ZYLOS_DIR', 'PM2_HOME', 'TMPDIR']) {
    const value = process.env[key];
    const liveHome = os.userInfo().homedir;
    assert.ok(value && value !== liveHome && !value.startsWith(liveHome + path.sep), key + ' must be isolated');
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'infer-'));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  fs.mkdirSync(path.join(root, '.zylos'), { recursive: true });
  const runtimeInfer = runtimeOptions?.(root);
  const ledger = path.join(legacyRunDir({ ZYLOS_DIR: root }), RUN_FILES.MODEL_CALLS);
  function usageRows() {
    if (!fs.existsSync(ledger)) return [];
    return fs.readFileSync(ledger, 'utf8').trimEnd().split('\n').map(JSON.parse);
  }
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
      onAcquire?.(caller);
      const lease = quota?.acquire(caller);
      acquired++;
      return { release() { lease?.release(); released++; onRelease?.(); onReleaseLease?.(); } };
    },
  };
  const gate = new AuthGate({});
  const auth = { resolveAuthContext: req => gate.resolveAuthContext(req) ?? {
    kind: 'api', scope: req.headers['x-fixture-scope'], principalId: 'api:fixture-api-key', credentialId: 'fixture-api-key',
  } };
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
    const component = req.headers['x-fixture-component'];
    if (component) {
      const readGrants = component === 'consumer' ? readConsumerGrants : () => [{ action: 'infer.use' }];
      attachComponent(req, component, readGrants(), readGrants);
    }
    const options = { auth, root, limiter, runtimeInfer };
    if (await handleInferRoutes(req, res, url, options)) return;
    if (await handleSpeechRoutes(req, res, url, options)) return;
    res.writeHead(404).end();
  });
  const request = (suffix, options, scope = 'infer.use', component = false) => fetch('http://127.0.0.1:' + dashboard + prefix + suffix, {
    ...options,
    headers: { 'x-fixture-scope': scope, ...(component && { 'x-fixture-component': component === true ? 'consumer' : component }) },
    signal: options.signal ?? AbortSignal.timeout(5_000),
  });
  const infer = (body, { scope, signal, component } = {}) =>
    request('/infer', { method: 'POST', body: JSON.stringify(body), signal }, scope, component);
  return {
    register, declareQuota, approveQuota, calls: () => calls, infoReads: () => infoReads, forwarded: () => forwarded,
    leaseCounts: () => [acquired, released],
    waitForRelease: () => new Promise(resolve => { onRelease = resolve; }),
    discover: (scope = 'infer.use') => request('', {}, scope),
    infer,
    async inferWithUsage(body, expected, options) {
      const before = usageRows().length;
      const response = await infer(body, options);
      const rows = usageRows();
      assert.equal(rows.length - before, expected ? 1 : 0);
      if (expected) {
        const { v, id, ts, runtime, caller, entries } = rows[before];
        assert.equal(v, 1);
        assert.equal(typeof id, 'string');
        assert.ok(Number.isSafeInteger(ts));
        assert.deepEqual({ runtime, caller, entries }, expected);
        assert.ok(!JSON.stringify(rows[before]).includes('fixture-api-key'));
      }
      return response;
    },
  };
}

async function expectError(response, status, code) {
  assert.equal(response.status, status);
  assert.equal((await response.json()).error.code, code);
}

test('inference permission and request validation run before contacting providers', async t => {
  const f = await fixture(t);
  await f.register('primary');
  await expectError(await f.infer({ provider: 'primary', model: 'vision' }, { scope: 'tts.use' }), 403, 'insufficient_scope');
  await expectError(await f.infer({ provider: 'primary', model: 'vision', timeout_ms: 60001 }), 400, 'invalid_request');
  await expectError(await f.infer({ provider: 'primary', model: 'vision', messages: [
    { role: 'user', content: [{ type: 'image_base64', media_type: 'image/gif', data: 'Z2lm' }] },
  ] }), 400, 'invalid_request');
  assert.equal(f.infoReads(), 0);
  assert.equal(f.calls(), 0);
  assert.deepEqual(f.leaseCounts(), [0, 0]);
});

// Run when capability discovery and provider-scoped model selection changes.
test('discovery projects permissions and reports models separately per provider', async t => {
  const f = await fixture(t);
  const stt = { available: false, reason: 'provider_not_configured', providers: [] };
  const infer = { ...stt, providers: [unavailableCore] };
  const tts = { ...stt };
  assert.deepEqual(await (await f.discover('stt.use,tts.use,infer.use')).json(), { stt, tts, infer });
  assert.deepEqual(await (await f.discover('stt.use,tts.use')).json(), { stt, tts });
  await expectError(await f.infer({ provider: 'primary', model: 'vision' }), 404, 'model_not_found');
  await f.register('primary', undefined, [profiles[0], { ...profiles[1], latency: 'bogus' }]);
  await f.register('secondary', undefined, [{ ...profiles[0], latency: 'fast' }]);
  const advertised = (await (await f.discover()).json()).infer;
  assert.deepEqual(advertised, { available: true, providers: [
    unavailableCore,
    { id: 'primary', available: true, models: advertisedModels(profiles) },
    { id: 'secondary', available: true, models: advertisedModels([profiles[0]]) },
  ] });
  await expectError(await f.infer({ provider: 'primary', model: 'nope' }), 404, 'model_not_found');
  await expectError(await f.infer({ provider: 'primary', model: 'text', messages: images }), 400, 'invalid_request');
  assert.equal(f.calls(), 0);
});

test('an unreachable target does not fall back to another provider with the same model', async t => {
  const f = await fixture(t);
  await f.register('primary', undefined, [profiles[0]]);
  await f.register('secondary', undefined, [profiles[0]], 500);
  const response = await f.infer({ provider: 'secondary', model: 'vision' });
  assert.equal(response.status, 502);
  const { error } = await response.json();
  assert.equal(error.code, 'provider_unreachable');
  assert.equal(error.recoverable, true);
  assert.equal(f.infoReads(), 1);
  assert.equal(f.calls(), 0);
  assert.deepEqual(f.leaseCounts(), [0, 0]);
});

// Run when external inference metadata validation or error mapping changes.
test('inference rejects provider metadata with a non-boolean vision flag', async t => {
  const f = await fixture(t);
  await f.register('primary', undefined, [{ ...profiles[0], vision: 'yes' }]);
  await expectError(await f.infer({ provider: 'primary', model: 'vision', messages: images }), 502, 'provider_unreachable');
  assert.equal(f.calls(), 0);
  assert.deepEqual(f.leaseCounts(), [0, 0]);
});

test('vision requests use the selected provider and return measured latency and parsed output', async t => {
  const f = await fixture(t);
  await f.register('primary');
  await f.register('secondary');
  const request = { provider: 'secondary', model: 'vision', messages: images, response_format: 'json' };
  const before = Date.now();
  const response = await f.inferWithUsage(request, null);
  assert.equal(response.status, 200);
  const { latency_ms, ...body } = await response.json();
  assert.ok(Number.isFinite(latency_ms) && latency_ms >= 0);
  assert.deepEqual(body, { ok: true, text: '{"answer":42}', json: { answer: 42 }, backend: 'secondary',
    usage: { input_tokens: 12, output_tokens: 6 } });
  const { deadline_ms, ...forwarded } = f.forwarded();
  assert.ok(deadline_ms >= before + 15000 && deadline_ms <= Date.now() + 15000);
  assert.deepEqual(forwarded, { profile: 'vision', messages: images, response_format: 'json', timeout_ms: 15000 });
  assert.equal(f.infoReads(), 1);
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
  await expectError(await f.infer({ provider: 'primary', model: 'vision' }), 502, 'provider_error');
  await expectError(await f.infer({ provider: 'secondary', model: 'text', response_format: 'json' }), 502, 'output_not_json');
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
  await expectError(await f.infer({ provider: 'primary', model: 'vision' }), 502, 'provider_error');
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
  await expectError(await f.infer({ provider: 'primary', model: 'vision', timeout_ms: 200 }), 504, 'provider_timeout');
  const { closed: timedOut } = await timeoutOpened;
  await timedOut;
  assert.deepEqual(f.leaseCounts(), [1, 1]);

  const release = f.waitForRelease();
  const controller = new AbortController();
  const clientOpened = opening();
  const client = f.infer({ provider: 'primary', model: 'vision' }, { signal: controller.signal });
  const { closed } = await clientOpened;
  controller.abort();
  await assert.rejects(client, { name: 'AbortError' });
  await Promise.all([closed, release]);
  assert.deepEqual(f.leaseCounts(), [2, 2]);
});

async function inferOk(f, options) {
  const response = await f.infer({ provider: options?.provider ?? 'primary', model: 'text' }, options);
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
  await expectRateLimit(await f.infer({ provider: 'primary', model: 'text' }), 59);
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
  await expectRateLimit(await f.infer({ provider: 'primary', model: 'text' }, caller), 60);
  assert.equal(f.calls(), 30);
});

test('inference applies saved approval to the next request of the same caller', { timeout: 10_000 }, async t => {
  const f = await fixture(t, { quotaNow: () => 1000 });
  f.declareQuota({ rpm: 60, concurrency: 2 });
  await f.register('primary');
  const caller = { component: true };
  for (let n = 0; n < 30; n++) await inferOk(f, caller);
  await expectRateLimit(await f.infer({ provider: 'primary', model: 'text' }, caller), 60);
  f.approveQuota({ rpm: 60, concurrency: 2 });
  for (let n = 30; n < 60; n++) await inferOk(f, caller);
  await expectRateLimit(await f.infer({ provider: 'primary', model: 'text' }, caller), 60);
  assert.equal(f.calls(), 60);
  await inferOk(f); // An API key principal still has its own empty window.
});

for (const outcome of ['success', 'disconnect']) {
  test('inference reopens a concurrent slot after ' + outcome, { timeout: 10_000 }, async t => {
    const f = await fixture(t, { quotaNow: () => 1000 });
    let opened;
    await f.register('primary', res => opened(res));
    function start(options) {
      const ready = new Promise(resolve => { opened = resolve; });
      const response = f.infer({ provider: 'primary', model: 'text' }, options);
      return { ready, response };
    }
    const controller = new AbortController();
    const held = start();
    const heldProvider = await held.ready;
    const release = f.waitForRelease();
    const ending = start({ signal: outcome === 'disconnect' ? controller.signal : undefined });
    const endingProvider = await ending.ready;
    const finish = res => res.end(JSON.stringify({
      ok: true, text: 'ok', backend: 'primary', usage: { input_tokens: 12, output_tokens: 6 },
    }));
    async function expectSuccess(response) {
      const body = await response.json();
      assert.equal(response.status, 200, JSON.stringify(body));
      assert.equal(body.ok, true);
    }
    await expectRateLimit(await f.infer({ provider: 'primary', model: 'text' }), 1);
    assert.equal(f.calls(), 2);
    if (outcome === 'success') {
      finish(endingProvider);
      await expectSuccess(await ending.response);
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

// Run when built-in discovery, model admission, or the runtime CLI boundary changes.
test('runtime discovery and inference validate model selection and invoke the adapter', { timeout: 10_000 }, async t => {
  let bin, capture, root, processEnv;
  let selectedRuntime = 'claude';
  const f = await fixture(t, { onAcquire() { selectedRuntime = 'agy'; }, runtimeOptions(fixtureRoot) {
    root = fixtureRoot;
    bin = path.join(root, '.local', 'bin');
    capture = path.join(root, 'launch.json');
    processEnv = { HOME: root, PATH: bin, ZZ_PARENT_SECRET: 'synthetic', ZZ_MANIFEST_SECRET: 'synthetic' };
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(root, '.env'),
      'ZYLOS_CLEAN_ENV=false\nANTHROPIC_API_KEY=synthetic\nZZ_DOTENV_SECRET=synthetic\nZYLOS_TMUX_ENV=ZZ_DOTENV_SECRET\n');
    fs.writeFileSync(path.join(root, '.zylos', 'runtime-env.manifest'), 'inherit ZZ_MANIFEST_SECRET\n');
    fs.writeFileSync(path.join(bin, 'claude'), `#!${process.execPath}
const fs = require('node:fs');
const input = fs.readFileSync(0, 'utf8');
const capture = ${JSON.stringify(capture)};
fs.writeFileSync(capture + '.next', JSON.stringify({
  argv: process.argv.slice(2), input, cwd: process.cwd(), env: process.env
}));
fs.renameSync(capture + '.next', capture);
if (input.includes('Wait for cancellation')) {
  setInterval(() => {}, 1000);
} else {
  console.log(JSON.stringify({type:'result', subtype:'success', is_error:false, result:'{"ok":true}',
    usage:{input_tokens:5, output_tokens:3, cache_read_input_tokens:2}}));
}
`, { mode: 0o700 });
    return createRuntimeInfer({
      root, defaultRuntimeId: () => selectedRuntime, readConfig: () => ({}), installedVersions: () => ({ claude: '99.0.0' }),
      processEnv, log() {},
    });
  } });
  const first = (await (await f.discover()).json()).infer;
  const [runtime] = first.providers;
  assert.equal(first.available, true);
  assert.equal(Object.hasOwn(first, 'profiles'), false);
  assert.equal(runtime.id, 'core');
  assert.equal(runtime.runtimes.find(({ id }) => id === 'claude').default, true);
  assert.ok(runtime.models.every(({ vision }) => vision));
  const selected = runtime.models.find(item => item.efforts.length);
  assert.ok(selected);
  const rawModel = selected.id.slice('claude/'.length);
  const literal = { type: 'text', text: 'Literal [image 1]' };
  const jpeg = { type: 'image_base64', media_type: 'image/jpeg', data: 'Yg==' };
  const request = { provider: 'core', model: selected.id, effort: selected.efforts[0],
    messages: [{ role: 'user', content: [literal, ...images[0].content, jpeg] }] };
  for (const field of ['model', 'effort']) {
    const response = await f.infer({ ...request, [field]: undefined });
    assert.equal(response.status, 400);
    const { error } = await response.json();
    assert.equal(error.code, 'invalid_request');
  }
  for (const patch of [{ effort: 'unlisted' },
    { messages: [{ role: 'tool', content: 'text' }] },
    { messages: [{ role: 'assistant', content: images[0].content }] }, { messages: [] }]) {
    await expectError(await f.infer({ ...request, ...patch }), 400, 'invalid_request');
  }
  assert.equal(fs.existsSync(capture), false);
  await f.register('core', undefined, profiles);
  await f.register('external', undefined, [{ ...profiles[0], name: selected.id }]);
  const { providers } = (await (await f.discover()).json()).infer;
  assert.deepEqual(providers.map(provider => provider.id), ['core', 'external']);
  await expectError(await f.infer({ provider: 'external', model: selected.id, effort: selected.efforts[0] }),
    400, 'invalid_request');
  await expectError(await f.infer({ provider: 'core', model: 'vision' }), 400, 'invalid_request');
  assert.equal(f.calls(), 0);
  assert.equal((await f.infer({ provider: 'external', model: selected.id })).status, 200);
  const expectedUsage = { runtime: 'claude', caller: 'infer', entries: [{
    model: rawModel, usage: { input_tokens: 5, output_tokens: 3, cache_read_input_tokens: 2 },
  }] };
  const response = await f.inferWithUsage({ ...request, response_format: 'json', max_tokens: 1 }, expectedUsage);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.backend, rawModel);
  assert.deepEqual(body.json, { ok: true });
  assert.deepEqual(body.usage, { input_tokens: 7, output_tokens: 3 });
  assert.equal(f.calls(), 1);
  const launched = JSON.parse(fs.readFileSync(capture, 'utf8'));
  assert.equal(launched.argv[launched.argv.indexOf('--model') + 1], rawModel);
  assert.equal(launched.argv[launched.argv.indexOf('--tools') + 1], '');
  assert.equal(launched.argv.includes('--strict-mcp-config'), true);
  assert.equal(launched.argv[launched.argv.indexOf('--effort') + 1], selected.efforts[0]);
  assert.deepEqual(JSON.parse(launched.input).message.content, [
    literal,
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aW1hZ2U=' } },
    { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'Yg==' } },
  ]);
  assert.equal(launched.env.ANTHROPIC_API_KEY, 'synthetic');
  assert.equal(launched.env.PATH.split(path.delimiter).includes(bin), true);
  assert.equal(Object.hasOwn(launched.env, 'ZZ_PARENT_SECRET'), false);
  assert.equal(Object.hasOwn(launched.env, 'ZZ_DOTENV_SECRET'), false);
  assert.equal(Object.hasOwn(launched.env, 'ZZ_MANIFEST_SECRET'), false);
  assert.equal(fs.existsSync(launched.cwd), false);
  const { launchEnvironment } = await import('../cli/lib/runtime/session-command.js');
  const compat = launchEnvironment(root, processEnv);
  assert.equal(compat.ZZ_PARENT_SECRET, 'synthetic');
  assert.equal(compat.ZZ_DOTENV_SECRET, 'synthetic');
  assert.equal(compat.ZZ_MANIFEST_SECRET, 'synthetic');
  fs.writeFileSync(path.join(root, '.env'),
    'ANTHROPIC_API_KEY=synthetic\nZZ_DOTENV_SECRET=synthetic\nZYLOS_TMUX_ENV=ZZ_DOTENV_SECRET\n');
  selectedRuntime = 'claude';
  const plain = await f.infer({ ...request, messages: [{ role: 'user', content: 'Hello' }] });
  assert.equal(plain.status, 200);
  assert.equal((await plain.json()).text, '{"ok":true}');
  const defaultLaunch = JSON.parse(fs.readFileSync(capture, 'utf8'));
  assert.deepEqual(defaultLaunch.env, launched.env);
  assert.deepEqual(JSON.parse(defaultLaunch.input).message.content, [{ type: 'text', text: 'Hello' }]);
  assert.equal(fs.existsSync(defaultLaunch.cwd), false);
  const clean = launchEnvironment(root, processEnv);
  assert.equal(clean.ZZ_MANIFEST_SECRET, 'synthetic');
  assert.equal(clean.ZZ_DOTENV_SECRET, 'synthetic');
  assert.equal(Object.hasOwn(clean, 'ZZ_PARENT_SECRET'), false);

  const prompt = 'Wait for cancellation';
  // The request deadline must exceed the test timeout so only disconnect can release the slot in time.
  const pendingRequest = { ...request, timeout_ms: 60_000, messages: [{ role: 'user', content: prompt }] };
  selectedRuntime = 'claude';
  const caller = new AbortController();
  const released = f.waitForRelease();
  const disconnect = f.infer(pendingRequest, { signal: caller.signal });
  const aborted = assert.rejects(disconnect, { name: 'AbortError' });
  let disconnectedLaunch = defaultLaunch;
  try {
    const until = Date.now() + 2000;
    while (!disconnectedLaunch.input.includes(prompt) && Date.now() < until) {
      await new Promise(resolve => setTimeout(resolve, 20));
      disconnectedLaunch = JSON.parse(fs.readFileSync(capture, 'utf8'));
    }
    assert.ok(disconnectedLaunch.input.includes(prompt));
  } finally {
    caller.abort();
    await aborted;
    await released;
  }
  selectedRuntime = 'claude';
  assert.equal((await f.infer(request)).status, 200);
});

// Run when isolating discovery failures or projecting provider availability changes.
test('discovery keeps per-provider reasons when Core module loading fails', async t => {
  const f = await fixture(t, { runtimeOptions: root => createRuntimeInfer({
    root,
    loadCore() { throw new TypeError('synthetic module loading failure'); },
    log() {},
  }) });
  await f.register('model-provider', undefined, []);
  await f.register('unreachable', undefined, profiles, 503);
  const unavailable = await f.discover();
  assert.equal(unavailable.status, 200);
  const { infer } = await unavailable.json();
  assert.deepEqual(infer, { available: false, reason: 'no_runtime_available', providers: [
    unavailableCore,
    { id: 'model-provider', available: false, reason: 'no_models', models: [] },
    { id: 'unreachable', available: false, reason: 'provider_unreachable' },
  ] });

  await f.register('ready', undefined, [profiles[0]]);
  const available = await f.discover('stt.use,tts.use,infer.use');
  assert.equal(available.status, 200);
  assert.deepEqual(await available.json(), {
    stt: { available: false, reason: 'provider_not_configured', providers: [] },
    tts: { available: false, reason: 'provider_not_configured', providers: [] },
    infer: {
      available: true,
      providers: [...infer.providers, { id: 'ready', available: true, models: advertisedModels([profiles[0]]) }],
    },
  });
});

for (const id of ['codex', 'agy']) {
  test(`runtime HTTP inference executes the synthetic ${id} CLI`, { timeout: 10_000 }, async t => {
    let capture;
    const f = await fixture(t, { runtimeOptions(root) {
      const bin = path.join(root, '.local', 'bin');
      capture = path.join(root, 'launch.jsonl');
      fs.mkdirSync(bin, { recursive: true });
      fs.writeFileSync(path.join(root, '.env'), 'GEMINI_API_KEY=synthetic\n');
      fs.writeFileSync(path.join(bin, id), `#!${process.execPath}
const fs = require('node:fs');
const argv = process.argv.slice(2);
if (argv.join(' ') === 'login status') {
  console.error('Logged in using ChatGPT');
} else if (argv.includes('mcp')) {
  console.log(JSON.stringify([{name: 'fixture-mcp'}]));
} else {
  const input = fs.readFileSync(0, 'utf8');
  const images = argv.flatMap((arg, index) => arg === '-i' ? [{
    file: require('node:path').basename(argv[index + 1]),
    data: fs.readFileSync(argv[index + 1], 'base64'),
    mode: fs.statSync(argv[index + 1]).mode & 0o777,
  }] : []);
  fs.appendFileSync(${JSON.stringify(capture)}, JSON.stringify({ argv, input, images, cwd: process.cwd() }) + '\\n');
  const usage = {input_tokens: 12, output_tokens: 6, ...(${JSON.stringify(id)} === 'codex'
    ? {cached_input_tokens: 8} : {thinking_tokens: 4, cache_read_tokens: 3})};
  if (${JSON.stringify(id)} === 'codex') {
    fs.writeFileSync(argv[argv.indexOf('--output-last-message') + 1], 'answer');
    if (input === 'Fail this turn') console.log(JSON.stringify({type: 'turn.failed'}));
    console.log(JSON.stringify({type: 'turn.completed', usage}));
  } else {
    console.log(JSON.stringify({event: 'result', result: {status: 'SUCCESS', response: 'answer', usage}}));
  }
}
`, { mode: 0o700 });
      return createRuntimeInfer({
        root, defaultRuntimeId: () => id, installedVersions: () => ({ [id]: '99.0.0' }), readConfig: () => ({}),
        processEnv: { HOME: root, PATH: bin }, log() {},
      });
    } });
    const isCodex = id === 'codex';
    const { providers: [runtime] } = (await (await f.discover()).json()).infer;
    const model = runtime.models.find(item => Boolean(item.efforts.length) === isCodex);
    assert.ok(model);
    assert.equal(model.vision, isCodex);
    const rawModel = model.id.slice(id.length + 1);
    const effort = model.efforts[0];
    const request = { provider: 'core', model: model.id, effort, messages: [{ role: 'user', content: 'Hello' }] };
    if (!isCodex) {
      await expectError(await f.infer({ ...request, messages: images }), 400, 'invalid_request');
      await expectError(await f.infer({ ...request, effort: 'low' }), 400, 'invalid_request');
      assert.equal(fs.existsSync(capture), false);
    }
    const expectedUsage = { runtime: id, caller: 'infer', entries: [{
      model: rawModel, usage: { input_tokens: 12, output_tokens: 6,
        ...(isCodex ? { cached_input_tokens: 8 } : { thinking_tokens: 4, cache_read_tokens: 3 }) },
    }] };
    const checkAnswer = async response => {
      assert.equal(response.status, 200);
      const { text, backend, usage } = await response.json();
      assert.equal(text, 'answer');
      assert.equal(backend, rawModel);
      assert.deepEqual(usage, { input_tokens: 12, output_tokens: 6 });
    };
    await checkAnswer(await f.inferWithUsage(request, expectedUsage));
    const pictureBlocks = [
      { type: 'text', text: 'Literal [image 1]' },
      { type: 'image_base64', media_type: 'image/png', data: 'YQ==' },
      { type: 'image_base64', media_type: 'image/jpeg', data: 'Yg==' },
    ];
    if (isCodex) {
      await checkAnswer(await f.infer({ ...request,
        messages: [{ role: 'user', content: pictureBlocks }, { role: 'assistant', content: 'Seen' }],
      }));
      const failed = await f.inferWithUsage({ ...request, messages: [{ role: 'user', content: 'Fail this turn' }] }, null);
      assert.equal(failed.status, 502);
      const { error } = await failed.json();
      assert.equal(error.code, 'provider_error');
    }
    if (isCodex) {
      await expectError(await f.inferWithUsage({ ...request, response_format: 'json' }, expectedUsage), 502, 'output_not_json');
      const componentUsage = { ...expectedUsage, caller: 'infer:fixture-client' };
      assert.equal((await f.inferWithUsage(request, componentUsage, { component: 'fixture-client' })).status, 200);
      assert.equal((await f.inferWithUsage(request, expectedUsage, { component: 'invalid component' })).status, 200);
    }
    const launches = fs.readFileSync(capture, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.equal(launches.length, isCodex ? 6 : 1);
    for (const { cwd } of launches) {
      assert.match(path.basename(cwd), /^zylos-infer-/);
      assert.equal(fs.existsSync(cwd), false);
    }
    const [plain, vision] = launches;
    if (isCodex) {
      assert.equal(plain.input, 'Hello');
      assert.equal(plain.argv[plain.argv.indexOf('-m') + 1], rawModel);
      assert.ok(plain.argv.includes(`model_reasoning_effort="${effort}"`));
      assert.ok(plain.argv.includes('mcp_servers={"fixture-mcp"={enabled=false}}'));
      assert.equal(plain.argv[plain.argv.indexOf('--sandbox') + 1], 'read-only');
      assert.deepEqual(plain.argv.slice(-2), ['--json', '-']);
      assert.equal(vision.argv.filter(arg => arg === '--json').length, 1);
      assert.deepEqual(vision.argv.slice(-6), ['-i', path.join(vision.cwd, 'image-1.png'),
        '-i', path.join(vision.cwd, 'image-2.jpg'), '--json', '-']);
      assert.equal(vision.input, 'User: Literal [image 1]\n[image 1]\n[image 2]\n\nAssistant: Seen');
      assert.deepEqual(vision.images, [
        { file: 'image-1.png', data: 'YQ==', mode: 0o600 },
        { file: 'image-2.jpg', data: 'Yg==', mode: 0o600 },
      ]);
    } else {
      assert.equal(plain.argv[plain.argv.indexOf('--model') + 1], rawModel);
      assert.equal(JSON.parse(plain.input).message.content, 'Hello');
    }
  });
}

// Run when instance admission ordering, cancellation, or either lease changes.
test('runtime admission protects caller quotas and holds slots through cooperative cancellation', { timeout: 10_000 }, async t => {
  const jobs = new Map();
  const started = new Map();
  const cancelled = Promise.withResolvers();
  const releaseCancelled = Promise.withResolvers();
  const pending = [];
  const admittedCallers = [];
  let rejectAcquire = false;
  let failRelease = false;
  t.after(async () => {
    releaseCancelled.resolve();
    for (const job of jobs.values()) job.resolve();
    await Promise.allSettled(pending);
  });
  const runtime = {
    id: 'synthetic',
    launch: { env: {} },
    identity: { findExecutable: () => 'synthetic' },
    infer: { vision: false, localSignIn: async () => 'unknown', async prepare({ system, signal }) {
      const gate = Promise.withResolvers();
      jobs.set(system, gate);
      started.get(system)?.resolve();
      if (system === 'cancel') {
        const abort = () => cancelled.resolve();
        if (signal.aborted) abort();
        else signal.addEventListener('abort', abort, { once: true });
        await cancelled.promise;
        await releaseCancelled.promise;
        signal.throwIfAborted();
      }
      await gate.promise;
      return { decode: () => ({ text: 'ok', usage: { input_tokens: 1, output_tokens: 1 } }) };
    } },
  };
  const modules = {
    'runtime/index.js': { SUPPORTED_RUNTIMES: ['synthetic', 'second'], getRuntime: async id => ({ ...runtime, id }) },
    'runtime/session-command.js': {
      launchEnvironment: () => ({}),
      backgroundCredential: () => ({ builtin: true }),
    },
    'model-catalog.js': {
      currentCatalog: () => ({}), modelsFor: () => [{ id: 'model', efforts: [] }], modelSelectionError: () => null,
    },
    'runtime/run-model.js': { runModel: async () => '' },
    'model-call-usage.js': { appendCallUsage },
  };
  const f = await fixture(t, {
    quotaNow: () => 1000,
    onAcquire(caller) {
      if (rejectAcquire) throw new ProviderError('rate_limited');
      admittedCallers.push(caller.component);
    },
    onReleaseLease() { if (failRelease) throw new Error('synthetic release failure'); },
    runtimeOptions: root => createRuntimeInfer({
      root, defaultRuntimeId: () => runtime.id, readConfig: () => ({}), installedVersions: () => ({}),
      loadCore: async file => modules[file], log() {},
    }),
  });
  await f.register('external');
  const request = { provider: 'core', model: 'synthetic/model', system: 'prompt' };
  rejectAcquire = true;
  await expectRateLimit(await f.infer(request), 1);
  rejectAcquire = false;
  const start = async (system, options = {}) => {
    const ready = Promise.withResolvers();
    started.set(system, ready);
    const { component, ...fields } = options;
    const response = f.infer({ ...request, system, ...fields }, { component });
    pending.push(response);
    void response.catch(error => ready.reject(error));
    await ready.promise;
    return { response };
  };
  const first = await start('cancel', { timeout_ms: 500, component: 'first' });
  await cancelled.promise;
  const second = await start('hold', { component: 'second', model: 'second/model' });
  const before = f.leaseCounts()[0];
  await expectRateLimit(await f.infer(request, { component: 'third' }), 1);
  assert.equal(f.leaseCounts()[0], before);
  assert.deepEqual(admittedCallers, ['first', 'second']);
  await inferOk(f, { component: 'third', provider: 'external' });

  releaseCancelled.resolve();
  await expectError(await first.response, 504, 'provider_timeout');
  const third = await start('next');
  jobs.get('next').resolve();
  failRelease = true;
  assert.equal((await third.response).status, 200);
  failRelease = false;
  jobs.get('hold').resolve();
  assert.equal((await second.response).status, 200);

  const fourth = await start('released');
  const fifth = await start('also released');
  jobs.get('released').resolve();
  jobs.get('also released').resolve();
  for (const run of [fourth, fifth]) assert.equal((await run.response).status, 200);
});

// Run when model selector validation or target-provider routing changes.
test('model selection validates before inference and checks only the selected provider', async t => {
  const checks = [];
  const launches = [];
  const ids = ['claude', 'codex', 'agy'];
  const shared = 'shared/model';
  let agyInstalled = false;
  const f = await fixture(t, { runtimeOptions(root) {
    const modules = {
      'runtime/index.js': { SUPPORTED_RUNTIMES: ids, getRuntime: async id => ({
        id, launch: {}, identity: { findExecutable: () => id === 'agy' && !agyInstalled ? null : id },
        infer: {
          vision: id !== 'agy',
          async localSignIn() {
            checks.push(id);
            return id === 'codex' ? 'signed_out' : 'signed_in';
          },
          prepare() {
            return { decode: () => ({ text: id, usage: { input_tokens: 1, output_tokens: 2 } }) };
          },
        },
      }) },
      'runtime/session-command.js': {
        launchEnvironment: () => ({}),
        backgroundCredential: () => ({ builtin: true }),
      },
      'model-catalog.js': {
        currentCatalog: () => ({}),
        modelsFor: () => [{ id: shared, efforts: ['high'] }],
        modelSelectionError: () => null,
      },
      'runtime/run-model.js': { runModel: async executable => { launches.push(executable); } },
      'model-call-usage.js': { appendCallUsage() {} },
    };
    return createRuntimeInfer({
      root, defaultRuntimeId: () => 'agy', installedVersions: () => ({}), readConfig: () => ({}),
      loadCore: file => modules[file],
    });
  } });
  const core = { provider: 'core', model: 'claude/' + shared, effort: 'high', system: 'test' };
  await f.register('external', undefined, [{ name: core.model, vision: false }]);
  await f.register('unreachable', undefined, profiles, 503);
  await f.register('core', undefined, [{ name: 'codex/claude-opus-5-5', vision: true }]);

  const invalid = [
    { profile: null }, { provider: undefined }, { model: 'claude' }, { effort: 5 },
  ];
  for (const patch of invalid) {
    const response = await f.infer({ ...core, ...patch });
    assert.equal(response.status, 400, JSON.stringify(patch));
    const { error } = await response.json();
    assert.equal(error.code, 'invalid_request');
    if (Object.hasOwn(patch, 'profile')) assert.match(error.message, /provider and model/);
  }

  for (const patch of [
    { provider: 'missing' }, { model: 'missing/' + shared },
    { model: 'codex/claude-opus-5-5' },
  ]) {
    const response = await f.infer({ ...core, ...patch });
    assert.equal(response.status, 404, JSON.stringify(patch));
    const { error } = await response.json();
    assert.equal(error.code, 'model_not_found');
    assert.equal(error.recoverable, false);
  }
  assert.deepEqual(checks, []);
  assert.equal(f.infoReads(), 0);
  await expectError(await f.infer({ ...core, model: 'agy/' + shared }), 503, 'provider_not_configured');
  await expectError(await f.infer({ ...core, model: 'codex/' + shared }), 502, 'provider_auth_failed');
  await expectError(await f.infer({ provider: 'unreachable', model: 'vision' }), 502, 'provider_unreachable');
  await expectError(await f.infer({ provider: 'external', model: 'Claude/' + shared }), 404, 'model_not_found');
  await expectError(await f.infer({ provider: 'external', model: core.model, messages: images }), 400, 'invalid_request');
  await expectError(await f.infer({ provider: 'external', model: core.model, effort: 'high' }), 400, 'invalid_request');
  await expectError(await f.infer({ ...core, effort: undefined }), 400, 'invalid_request');
  await expectError(await f.infer({ ...core, effort: 'medium' }), 400, 'invalid_request');
  assert.deepEqual([...new Set(checks)].sort(), ['claude', 'codex']);
  assert.deepEqual(launches, []);
  assert.equal(f.calls(), 0);
  assert.deepEqual(f.leaseCounts(), [0, 0]);

  const before = f.infoReads();
  const result = await f.infer(core);
  assert.equal(result.status, 200);
  assert.equal((await result.json()).backend, shared);
  assert.deepEqual(launches, ['claude']);
  assert.equal(f.infoReads(), before);
  assert.equal(f.calls(), 0);
  const external = await f.infer({ provider: 'external', model: core.model });
  assert.equal(external.status, 200);
  assert.equal(f.forwarded().profile, core.model);
  assert.deepEqual(launches, ['claude']);
  agyInstalled = true;
  const agyModel = 'agy/' + shared;
  await expectError(await f.infer({ ...core, model: agyModel, messages: images }), 400, 'invalid_request');
  assert.deepEqual(launches, ['claude']);
  const agy = await f.infer({ ...core, model: agyModel });
  assert.equal(agy.status, 200);
  assert.equal((await agy.json()).text, 'agy');
  assert.deepEqual(launches, ['claude', 'agy']);
});
