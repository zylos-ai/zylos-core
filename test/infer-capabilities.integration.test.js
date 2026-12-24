// Run under a dedicated test user with isolated HOME, ZYLOS_DIR, PM2_HOME,
// short TMPDIR and TZ=Asia/Singapore. Uses ephemeral loopback servers and a
// fixture-owned provider registry. PM2, tmux and databases are not started.
// Covers inference routing, provider boundaries, and runtime inference ledger writes.
// Run for changes to infer-routes.js, infer-limiter.js, capability-provider.js, component quota
// projection, inference metadata in provider-info.js, infer-runtime.js,
// model-call-usage.js, or runtime adapters' infer decode.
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
  await expectError(await f.infer({ profile: 'vision' }, { scope: 'tts.use' }), 403, 'insufficient_scope');
  await expectError(await f.infer({ profile: 'vision', timeout_ms: 60001 }), 400, 'invalid_request');
  await expectError(await f.infer({ profile: 'vision', messages: [
    { role: 'user', content: [{ type: 'image_base64', media_type: 'image/gif', data: 'Z2lm' }] },
  ] }), 400, 'invalid_request');
  assert.equal(f.infoReads(), 0);
  assert.equal(f.calls(), 0);
  assert.deepEqual(f.leaseCounts(), [0, 0]);
});

// Run when capability discovery, profile validation, or conflict handling changes.
test('discovery projects permissions and reports unconfigured and conflicting profiles', async t => {
  const f = await fixture(t);
  const infer = { available: false, reason: 'provider_not_configured' };
  const stt = { ...infer, providers: [] };
  const tts = { ...stt };
  assert.deepEqual(await (await f.discover('stt.use,tts.use,infer.use')).json(), { stt, tts, infer });
  assert.deepEqual(await (await f.discover('stt.use,tts.use')).json(), { stt, tts });
  await expectError(await f.infer({ profile: 'vision' }), 503, 'provider_not_configured');
  await f.register('primary', undefined, [profiles[0], { ...profiles[1], latency: 'bogus' }]);
  await f.register('secondary', undefined, [{ ...profiles[0], latency: 'fast' }]);
  const advertised = (await (await f.discover()).json()).infer;
  assert.deepEqual(advertised, { available: true, profiles: [
    { name: 'vision', vision: true, provider: 'primary' },
    { name: 'text', vision: false, provider: 'primary' },
    { name: 'vision', vision: true, provider: 'secondary', available: false, reason: 'name_conflict' },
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
  const response = await f.inferWithUsage(request, null);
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

for (const outcome of ['success', 'disconnect']) {
  test('inference reopens a concurrent slot after ' + outcome, { timeout: 10_000 }, async t => {
    const f = await fixture(t, { quotaNow: () => 1000 });
    let opened;
    await f.register('primary', res => opened(res));
    function start(options) {
      const ready = new Promise(resolve => { opened = resolve; });
      const response = f.infer({ profile: 'text' }, options);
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
    await expectRateLimit(await f.infer({ profile: 'text' }), 1);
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
      root, runtimeId: () => selectedRuntime, readConfig: () => ({}), installedVersions: () => ({ claude: '99.0.0' }),
      processEnv, log() {},
    });
  } });
  const first = (await (await f.discover()).json()).infer;
  const [runtime] = first.profiles;
  assert.equal(first.available, true);
  assert.equal(first.profiles.length, 1);
  assert.equal(runtime.provider, 'core');
  assert.equal(runtime.vision, true);
  assert.equal(Object.hasOwn(runtime, 'latency'), false);
  assert.equal(Object.hasOwn(runtime, 'default'), false);
  const selected = runtime.models.find(item => item.efforts.length);
  assert.ok(selected);
  const literal = { type: 'text', text: 'Literal [image 1]' };
  const jpeg = { type: 'image_base64', media_type: 'image/jpeg', data: 'Yg==' };
  const request = { profile: 'runtime', model: selected.id, effort: selected.efforts[0],
    messages: [{ role: 'user', content: [literal, ...images[0].content, jpeg] }] };
  for (const field of ['model', 'effort']) {
    const response = await f.infer({ ...request, [field]: undefined });
    assert.equal(response.status, 400);
    const { error } = await response.json();
    assert.equal(error.code, 'invalid_request');
  }
  for (const patch of [{ model: '--unknown' }, { model: 'not a model' }, { model: 'unknown' }, { effort: 'unlisted' },
    { messages: [{ role: 'tool', content: 'text' }] },
    { messages: [{ role: 'assistant', content: images[0].content }] }, { messages: [] }]) {
    await expectError(await f.infer({ ...request, ...patch }), 400, 'invalid_request');
  }
  assert.equal(fs.existsSync(capture), false);
  await f.register('external', undefined, [{ ...profiles[0], name: 'runtime' }]);
  const advertised = (await (await f.discover()).json()).infer.profiles;
  assert.equal(advertised[1].name, 'runtime');
  assert.equal(advertised[1].provider, 'external');
  assert.equal(advertised[1].available, false);
  assert.equal(advertised[1].reason, 'name_conflict');
  await f.register('other', undefined, [profiles[1]]);
  await expectError(await f.infer({ profile: 'text', model: selected.id }), 400, 'invalid_request');
  await expectError(await f.infer({ profile: 'text', effort: selected.efforts[0] }), 400, 'invalid_request');
  const expectedUsage = { runtime: 'claude', caller: 'infer', entries: [{
    model: selected.id, usage: { input_tokens: 5, output_tokens: 3, cache_read_input_tokens: 2 },
  }] };
  const response = await f.inferWithUsage({ ...request, response_format: 'json', max_tokens: 1 }, expectedUsage);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.backend, selected.id);
  assert.deepEqual(body.json, { ok: true });
  assert.deepEqual(body.usage, { input_tokens: 7, output_tokens: 3 });
  assert.equal(f.calls(), 0);
  const launched = JSON.parse(fs.readFileSync(capture, 'utf8'));
  assert.equal(launched.argv[launched.argv.indexOf('--model') + 1], selected.id);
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

test('runtime discovery survives failed provider metadata and omits unavailable adapters', async t => {
  const logs = [];
  let lookupError;
  let adapter = { infer: { vision: false, prepare: () => ({
    decode: () => ({ text: 'ok', usage: { input_tokens: 1, output_tokens: 2 } }),
  }) }, launch: {}, identity: { findExecutable: () => null } };
  const catalog = await import('../cli/lib/model-catalog.js');
  const modules = {
    'runtime/index.js': { getRuntime() {
      if (lookupError) throw lookupError;
      return adapter;
    } },
    'runtime/session-command.js': { launchEnvironment: () => ({}) },
    'model-catalog.js': {
      ...catalog,
      modelsFor: () => [{ id: 'current' }, { id: 'old', deprecated: true }, { id: 'future', minRuntimeVersion: '2.0.0' }],
      effortsFor: () => [],
    },
    'runtime/run-model.js': { runModel: async () => '' },
    'model-call-usage.js': { appendCallUsage },
  };
  const f = await fixture(t, { runtimeOptions: root => createRuntimeInfer({
    root, runtimeId: () => 'synthetic', readConfig: () => ({}),
    installedVersions: () => ({ synthetic: '1.0.0' }), loadCore: file => modules[file],
    log: (...args) => logs.push(args),
  }) });
  const discover = async () => (await (await f.discover()).json()).infer;
  assert.deepEqual(await discover(), { available: false, reason: 'provider_not_configured' });
  adapter = { ...adapter, id: 'synthetic', identity: { findExecutable: () => 'fake-cli' } };
  await f.register('external', undefined, profiles, 503);
  assert.deepEqual(await discover(), { available: true, profiles: [{
    name: 'runtime', vision: false, provider: 'core', runtime: 'synthetic', models: [{ id: 'current', efforts: [] }],
  }] });
  const request = { profile: 'runtime', system: 'test', model: 'current' };
  for (const model of ['old', 'future']) {
    await expectError(await f.infer({ ...request, model }), 400, 'invalid_request');
  }
  assert.deepEqual(f.leaseCounts(), [0, 0]);
  assert.equal((await f.infer(request)).status, 200);
  adapter = { ...adapter, infer: undefined };
  assert.deepEqual(await discover(), { available: false, reason: 'provider_unreachable' });
  assert.deepEqual(logs.filter(([event]) => event === '[infer] runtime profile unavailable'), []);

  await f.register('healthy');
  lookupError = new TypeError('synthetic runtime lookup failure');
  const response = await f.discover('infer.use,stt.use,tts.use');
  assert.equal(response.status, 200);
  const { infer, stt, tts } = await response.json();
  assert.equal(infer.available, true);
  assert.deepEqual(infer.profiles, profiles.map(profile => ({ ...profile, provider: 'healthy' })));
  assert.deepEqual(stt, { available: false, reason: 'provider_not_configured', providers: [] });
  assert.deepEqual(tts, stt);
  await inferOk(f);
  assert.deepEqual(logs.filter(([event]) => event === '[infer] runtime profile unavailable'),
    [['[infer] runtime profile unavailable', 'TypeError']]);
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
if (argv.includes('mcp')) {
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
        root, runtimeId: () => id, installedVersions: () => ({ [id]: '99.0.0' }), readConfig: () => ({}),
        processEnv: { HOME: root, PATH: bin }, log() {},
      });
    } });
    const isCodex = id === 'codex';
    const { profiles: [runtime] } = (await (await f.discover()).json()).infer;
    assert.equal(runtime.vision, isCodex);
    const model = runtime.models.find(item => Boolean(item.efforts.length) === isCodex);
    assert.ok(model);
    const effort = model.efforts[0];
    const request = { profile: 'runtime', model: model.id, effort, messages: [{ role: 'user', content: 'Hello' }] };
    if (!isCodex) {
      await expectError(await f.infer({ ...request, messages: images }), 400, 'invalid_request');
      await expectError(await f.infer({ ...request, effort: 'low' }), 400, 'invalid_request');
      assert.equal(fs.existsSync(capture), false);
    }
    const expectedUsage = { runtime: id, caller: 'infer', entries: [{
      model: model.id, usage: { input_tokens: 12, output_tokens: 6,
        ...(isCodex ? { cached_input_tokens: 8 } : { thinking_tokens: 4, cache_read_tokens: 3 }) },
    }] };
    const checkAnswer = async response => {
      assert.equal(response.status, 200);
      const { text, backend, usage } = await response.json();
      assert.equal(text, 'answer');
      assert.equal(backend, model.id);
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
      assert.equal(plain.argv[plain.argv.indexOf('-m') + 1], model.id);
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
      assert.equal(plain.argv[plain.argv.indexOf('--model') + 1], model.id);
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
    infer: { vision: false, async prepare({ system, signal }) {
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
    'runtime/index.js': { getRuntime: async () => runtime },
    'runtime/session-command.js': { launchEnvironment: () => ({}) },
    'model-catalog.js': {
      currentCatalog: () => ({}), modelsFor: () => [{ id: 'model' }], modelSelectionError: () => null, effortsFor: () => [],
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
      root, runtimeId: () => runtime.id, readConfig: () => ({}), installedVersions: () => ({}),
      loadCore: async file => modules[file], log() {},
    }),
  });
  await f.register('external');
  const request = { profile: 'runtime', model: 'model', system: 'prompt' };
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
  const second = await start('hold', { component: 'second' });
  const before = f.leaseCounts()[0];
  await expectRateLimit(await f.infer(request, { component: 'third' }), 1);
  assert.equal(f.leaseCounts()[0], before);
  assert.deepEqual(admittedCallers, ['first', 'second']);
  await inferOk(f, { component: 'third' });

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
