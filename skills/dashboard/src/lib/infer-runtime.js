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
  root, runtimeId, readConfig, installedVersions, loadCore = loadCoreModule, log = console.info,
  processEnv = process.env, now = Date.now, mkdtemp = fs.promises.mkdtemp, cleanup = removeOwnedTree,
}) {
  let active = 0;
  let warnedInvalidLimit = false;
  let warnedProfileUnavailable = false;
  return {
    async profile() {
      try {
        const id = runtimeId();
        const [{ getRuntime }, { launchEnvironment }, catalog] = await Promise.all([
          loadCore('runtime/index.js'), loadCore('runtime/session-command.js'), loadCore('model-catalog.js'),
        ]);
        const runtime = await getRuntime(id);
        if (typeof runtime.infer?.prepare !== 'function') return null;
        const env = launchEnvironment(root, processEnv, { runtimeEnv: runtime.launch.env, baseOnly: true });
        const executable = runtime.identity.findExecutable(env);
        if (!executable) return null;
        const installedVersion = installedVersions()[id];
        const currentCatalog = catalog.currentCatalog({ zylosDir: root });
        const fallbackEfforts = Array.isArray(runtime.launch.efforts) ? runtime.launch.efforts : [];
        const models = catalog.modelsFor(id, currentCatalog)
          .filter(entry => !catalog.modelSelectionError(entry, installedVersion, null))
          .map(({ id: model }) => ({ id: model, efforts: catalog.effortsFor(id, model, fallbackEfforts, currentCatalog) }));
        return {
          profile: { name: 'runtime', vision: runtime.infer.vision, provider: 'core', runtime: id, models },
          plan: { runtime, executable, env, vision: runtime.infer.vision, models },
        };
      } catch (error) {
        if (!warnedProfileUnavailable) {
          warnedProfileUnavailable = true;
          log('[infer] runtime profile unavailable', error?.name ?? 'Error');
        }
        return null;
      }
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
          throw new ProviderError('invalid_request', 'Images are unsupported for this profile');
        }
        remaining();
        tmpRoot = await fs.promises.realpath(os.tmpdir());
        cwd = await mkdtemp(path.join(tmpRoot, 'zylos-infer-'));
        remaining();
        const { system, model, effort } = fields;
        const prepared = await plan.runtime.infer.prepare({
          system, messages, cwd, env: plan.env, model, effort, signal: budget,
        });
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
