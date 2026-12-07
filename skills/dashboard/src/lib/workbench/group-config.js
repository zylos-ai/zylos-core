import { getDashboardRuntime } from '../runtime/index.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { configFailure, createConfigHandler } from '../../../../comm-bridge/scripts/c4-config-handler.js';
import { loadCoreModule as defaultLoadCoreModule } from '../core-modules.js';

const unknown = message => ({ ok: false, unknown: true, error: { code: 'RESULT_UNKNOWN', message } });
function parse(stdout) {
  try {
    const value = JSON.parse(stdout);
    return typeof value?.ok === 'boolean' ? value : null;
  } catch { return null; }
}

export async function describeSessionModel(runtime, model) {
  if (!runtime || typeof model !== 'string') return null;
  const editor = (await getDashboardRuntime(runtime)).modelCatalog?.sessionModel;
  return editor?.describe(model) ?? null;
}

async function describeResult(result) {
  const desired = result?.data?.desired;
  if (!result?.ok || desired?.mode !== 'override') return result;
  const custom = await describeSessionModel(desired.runtime, desired.model);
  return custom ? { ...result, data: { ...result.data, desired: { ...desired, custom } } } : result;
}

/** Configuration writes are submitted once; the caller owns the one readback. */
export function createGroupConfig({ zylosDir, execute = promisify(execFile), env = process.env,
  loadCoreModule = defaultLoadCoreModule } = {}) {
  const childEnv = { ...env, ZYLOS_DIR: zylosDir };
  delete childEnv.ZYLOS_SESSION_GROUP;
  async function command(args) {
    try {
      const { stdout } = await execute('zylos', args, { env: childEnv, timeout: 15000, maxBuffer: 1024 * 1024 });
      return parse(stdout) ?? unknown('Core returned no result envelope');
    } catch (error) {
      return parse(error.stdout) ?? unknown(error.message ?? 'Core command failed');
    }
  }
  async function get(key, observeRunning = () => undefined) {
    try {
      const [{ openReadStore }, { readSessionMode }] = await Promise.all([
        loadCoreModule('c4-read-store.js'), loadCoreModule('config.js'),
      ]);
      const { store, close } = await openReadStore(zylosDir);
      try {
        const handle = createConfigHandler({ store, readSessionMode: () => readSessionMode().mode, observeRunning });
        const runtime = await handle('runtime', { action: 'get', sessionGroup: key });
        const resolvedRuntime = runtime.data.resolved?.runtime;
        if (typeof resolvedRuntime !== 'string') {
          return { runtime: unknown('Core returned no resolved runtime'), model: null };
        }
        const model = await handle('model', { action: 'get', sessionGroup: key, runtime: resolvedRuntime })
          .catch(error => configFailure(error));
        return { runtime, model: await describeResult(model) };
      } finally {
        close();
      }
    } catch (error) {
      return { runtime: configFailure(error), model: null };
    }
  }
  async function submit(key, change) {
    if (change?.kind === 'runtime') {
      const args = change.value === 'inherit'
        ? ['group', 'runtime', 'reset', '--group', key, '--json']
        : ['group', 'runtime', 'set', '--group', key, '--runtime', change.value, '--json'];
      if (typeof change.value !== 'string' || !change.value) {
        return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'A runtime is required' } };
      }
      if (change.confirmed === true) args.push('--yes');
      return command(args);
    }
    if (change?.kind === 'model') {
      let model = change.model;
      if (!change.reset && model && typeof model === 'object') {
        const editor = (await getDashboardRuntime(change.runtime).catch(() => null))?.modelCatalog?.sessionModel;
        model = editor?.encode(model);
      }
      if (typeof change.runtime !== 'string' || !change.runtime || (!change.reset &&
          (typeof model !== 'string' || !model.trim() || typeof change.effort !== 'string' || !change.effort.trim()))) {
        return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'A runtime and a complete model/effort pair are required' } };
      }
      const args = change.reset
        ? ['group', 'model', 'reset', '--group', key, '--runtime', change.runtime, '--json']
        : ['group', 'model', 'set', '--group', key, '--runtime', change.runtime,
          '--model', model, '--effort', change.effort, '--json'];
      if (change.confirmed === true) args.push('--yes');
      return describeResult(await command(args));
    }
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'Submit one runtime or model change' } };
  }
  return { get, submit };
}
