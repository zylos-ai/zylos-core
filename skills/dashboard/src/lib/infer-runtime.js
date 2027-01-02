import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { removeOwnedTree } from '../../../comm-bridge/scripts/remove-owned-tree.js';
import { ProviderError } from './capability-provider.js';
import { loadCoreModule } from './core-modules.js';

export function runtimeMessages({ system, messages = [] }) {
  let index = 0;
  const structured = messages.map(({ role, content }) => {
    if (role !== 'user' && role !== 'assistant') throw new ProviderError('invalid_request', 'Invalid message role');
    const parts = typeof content === 'string' ? [{ type: 'text', text: content }] : content.map(block => {
      if (block.type === 'text') return { type: 'text', text: block.text };
      if (role !== 'user') throw new ProviderError('invalid_request', 'Images require a user message');
      return { type: 'image', index: ++index, media_type: block.media_type, data: block.data };
    });
    return { role, parts };
  });
  if (!system && !structured.some(({ parts }) => parts.some(part => part.type === 'image' || part.text.length))) {
    throw new ProviderError('invalid_request', 'Inference requires system instructions or message content');
  }
  return structured;
}

export function createRuntimeInfer({
  root, defaultRuntimeId, readConfig, installedVersions, loadCore = loadCoreModule, log = console.info,
  processEnv = process.env, now = Date.now, mkdtemp = fs.promises.mkdtemp, cleanup = removeOwnedTree,
}) {
  let active = 0;
  let warnedInvalidLimit = false;
  let warnedDiscoveryUnavailable = false;
  const signInCache = new Map();

  async function sources() {
    const [runtimes, { launchEnvironment, backgroundCredential }, catalog] = await Promise.all([
      loadCore('runtime/index.js'), loadCore('runtime/session-command.js'), loadCore('model-catalog.js'),
    ]);
    const current = catalog.currentCatalog({ zylosDir: root });
    const versions = installedVersions();
    return { ...runtimes, launchEnvironment, backgroundCredential, catalog, current, versions };
  }

  function selectableModels(id, { catalog, current, versions }) {
    return catalog.modelsFor(id, current)
      .filter(entry => !catalog.modelSelectionError(entry, versions[id], null));
  }

  function modelMetadata(plan, entry) {
    const { runtime } = plan;
    return {
      id: `${runtime.id}/${entry.id}`,
      runtime: runtime.id,
      vision: plan.vision,
      efforts: entry.efforts,
    };
  }

  async function localSignIn(runtime, executable, env, credential) {
    // Fingerprint the effective environment without retaining plaintext credentials in the key.
    const envFingerprint = createHash('sha256')
      .update(JSON.stringify(Object.entries(env).sort(([a], [b]) => a.localeCompare(b))))
      .digest('hex');
    const key = JSON.stringify([executable, envFingerprint, credential?.id, credential?.meta?.rev]);
    const cached = signInCache.get(runtime.id);
    if (cached?.key === key && cached.expiresAt > now()) return cached.promise;
    const record = { key, expiresAt: Infinity };
    record.promise = Promise.resolve()
      .then(() => runtime.infer.localSignIn({ executable, env, credential }))
      .catch(() => 'unknown')
      .finally(() => { record.expiresAt = now() + 60_000; });
    signInCache.set(runtime.id, record);
    return record.promise;
  }

  async function prepareRuntime(id, { getRuntime, launchEnvironment, backgroundCredential }) {
    const runtime = await getRuntime(id);
    if (typeof runtime.infer?.prepare !== 'function') return { reason: 'runtime_unavailable' };
    const credential = backgroundCredential(root, runtime);
    const env = launchEnvironment(root, processEnv, {
      runtimeEnv: runtime.launch.env, baseOnly: true, ...(credential && { credential, adapter: runtime }),
    });
    const executable = runtime.identity.findExecutable(env);
    if (!executable) return { reason: 'runtime_unavailable' };
    if (await localSignIn(runtime, executable, env, credential) === 'signed_out') return { reason: 'not_signed_in' };
    return { plan: { runtime, executable, env, credential, vision: runtime.infer.vision } };
  }

  return {
    async discover() {
      let source;
      try {
        source = await sources();
      } catch (error) {
        if (!warnedDiscoveryUnavailable) {
          warnedDiscoveryUnavailable = true;
          log('[infer] runtime discovery unavailable', error?.name ?? 'Error');
        }
        return { id: 'core', available: false, reason: 'no_runtime_available', runtimes: [], models: [] };
      }
      const defaultId = defaultRuntimeId();
      const entries = await Promise.all(source.SUPPORTED_RUNTIMES.map(async id => {
        const state = { id, ...(id === defaultId && { default: true }) };
        try {
          const { plan, reason } = await prepareRuntime(id, source);
          if (plan) {
            const models = selectableModels(id, source).map(entry => modelMetadata(plan, entry));
            return { state: { ...state, available: true }, models };
          }
          return { state: { ...state, available: false, reason }, models: [] };
        } catch (error) {
          log('[infer] runtime unavailable', { runtime: id, error: error?.name ?? 'Error' });
          return { state: { ...state, available: false, reason: 'runtime_unavailable' }, models: [] };
        }
      }));
      const models = entries.flatMap(entry => entry.models);
      const runtimes = entries.map(entry => entry.state);
      const available = models.length > 0;
      const reason = runtimes.some(runtime => runtime.available) ? 'no_models' : 'no_runtime_available';
      return { id: 'core', available, ...(!available && { reason }), runtimes, models };
    },
    async resolve(id, rawModel) {
      const source = await sources();
      const entry = source.SUPPORTED_RUNTIMES.includes(id) &&
        selectableModels(id, source).find(model => model.id === rawModel);
      if (!entry) throw new ProviderError('model_not_found');
      const { plan, reason } = await prepareRuntime(id, source);
      if (!plan) {
        throw new ProviderError(reason === 'not_signed_in' ? 'provider_auth_failed' : 'provider_not_configured');
      }
      return { plan, model: modelMetadata(plan, entry), rawModel };
    },
    tryAcquire() {
      const configured = readConfig().infer_runtime_concurrency;
      let limit = 2;
      if (Number.isSafeInteger(configured) && configured > 0) limit = configured;
      else if (configured !== undefined && !warnedInvalidLimit) {
        warnedInvalidLimit = true;
        log('[infer] invalid infer_runtime_concurrency');
      }
      if (active >= limit) throw new ProviderError('rate_limited');
      active++;
      return () => { active--; };
    },
    async run(plan, fields, messages, { signal, deadline, caller = 'infer' }) {
      const started = now();
      let cwd, tmpRoot;
      let code = 'provider_error';
      let expiration;
      const timeout = () => new ProviderError('provider_timeout');
      const remaining = () => {
        signal.throwIfAborted();
        const left = deadline - now();
        if (expiration?.aborted || left <= 0) throw timeout();
        return left;
      };
      try {
        expiration = AbortSignal.timeout(remaining());
        const budget = AbortSignal.any([signal, expiration]);
        const [{ runModel }, { appendCallUsage }] = await Promise.all([
          loadCore('runtime/run-model.js'), loadCore('model-call-usage.js'),
        ]);
        if (!plan.vision && messages.some(({ parts }) => parts.some(part => part.type === 'image'))) {
          throw new ProviderError('invalid_request', 'Images are unsupported for this model');
        }
        remaining();
        tmpRoot = await fs.promises.realpath(os.tmpdir());
        cwd = await mkdtemp(path.join(tmpRoot, 'zylos-infer-'));
        remaining();
        const { system, model, effort } = fields;
        const prepared = await plan.runtime.infer.prepare({
          system, messages, cwd, env: plan.env, model, effort, signal: budget, credential: plan.credential,
        });
        if (typeof plan.runtime.credentials?.accountIdentity === 'function') {
          const { checkAccount } = await loadCore('credentials/account.js');
          try {
            await checkAccount(plan.runtime, plan.credential, { cwd, accountContext: prepared.accountContext, signal: budget });
          } catch (error) {
            log('[infer]', error.code, error.reason, plan.credential?.id);
            throw error;
          }
        }
        const stdout = await runModel(plan.executable, prepared, {
          cwd, timeout: remaining(), signal: budget, outputLimit: 4 * 1024 * 1024, label: 'Runtime inference',
        });
        const { text, usage, entries } = prepared.decode(stdout, { cwd });
        appendCallUsage({ runtimeId: plan.runtime.id, caller, entries, env: plan.env });
        remaining();
        code = 'ok';
        return { ok: true, text, backend: model, usage };
      } catch (error) {
        if (signal.aborted) {
          code = 'disconnected';
          throw error;
        }
        if (expiration?.aborted || now() >= deadline || error?.message === 'Runtime inference call timed out') {
          code = 'provider_timeout';
          throw timeout();
        }
        if (error instanceof ProviderError) {
          code = error.code;
          throw error;
        }
        throw new ProviderError('provider_error', 'Runtime inference failed');
      } finally {
        if (cwd) {
          try { await cleanup(tmpRoot, cwd); }
          catch (error) { log('[infer] cleanup_failed', error?.name ?? 'Error'); }
        }
        log('[infer]', { runtime: plan.runtime.id, model: fields.model, effort: fields.effort, duration_ms: now() - started, code });
      }
    },
  };
}
