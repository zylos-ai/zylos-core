import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { updateConfigWithLock } from '../../config-lock.js';
import { readConfigStrict, configUnreadable } from '../../config-store.js';
import { ZYLOS_DIR } from '../../config.js';
import { launchEnvironment, runtimeExecutable } from '../session-command.js';
import { providerSettings } from './hooks.js';
import { baseModelLabel, catalogError, customModel, efforts, modelRows, parseModels, releaseRows, splitModel } from './model-catalog.js';

export { customModel, efforts, modelRows, parseModels, splitModel };

export const noEffort = 'not_applicable';
export const env = Object.freeze({
  fromDotenv: Object.freeze([]),
  fromDotenvOrProcess: Object.freeze(['GEMINI_API_KEY', 'GOOGLE_GEMINI_BASE_URL', 'HTTPS_PROXY']),
  fixed: Object.freeze({ AGY_CLI_DISABLE_AUTO_UPDATE: 'true' }),
});
const key = 'agy_session_model';
const configFile = root => path.join(root, '.zylos/config.json');

const normalizeLabel = label => label.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/-$/, '');
const observedIds = new Map();
for (const { id, label } of modelRows(releaseRows.join('\n'))) {
  observedIds.set(normalizeLabel(label), id);
  const { model, effort } = splitModel(id);
  if (effort) observedIds.set(normalizeLabel(baseModelLabel(label, effort)), model);
}

export function observedModelId(label) {
  if (typeof label !== 'string') return null;
  const normalized = normalizeLabel(label);
  return observedIds.get(normalized) ?? normalized;
}

export function modelId(model, effort) {
  if (model?.startsWith(customModel + ':')) return model;
  return effort && effort !== noEffort ? `${model}-${effort}` : model;
}

export function settingsArgs(root, apiKey, { forceSubscription = false, orchestrator } = {}) {
  const settings = providerSettings({ trustedWorkspaces: [root], agentMode: "" }, apiKey);
  if (orchestrator !== undefined) settings.orchestrator = orchestrator;
  if (forceSubscription && !apiKey) settings.modelProvider = '';
  return ['--settings', JSON.stringify(settings)];
}

function classify(error) {
  if (error.code === 'RUNTIME_NOT_INSTALLED' || error.code === 'ENOENT') {
    return catalogError('not_installed', 'Antigravity CLI is unavailable.');
  }
  if (error.code === 'ETIMEDOUT' || (error.killed && error.signal === 'SIGKILL')) {
    return catalogError('timeout', 'The Antigravity model catalog request timed out.');
  }
  if (/Please sign in|not logged in|authentication required/i.test(`${error.stdout ?? ''}\n${error.stderr ?? ''}`)) {
    return catalogError('not_logged_in', 'Sign in to Antigravity to load its models.');
  }
  return catalogError('command_failed', 'Antigravity could not load its model catalog.');
}

function commandArgs(root, sourceEnv) {
  const command = runtimeExecutable('agy', sourceEnv);
  const runtimeEnv = launchEnvironment(root, sourceEnv, { runtimeEnv: env });
  return [command, [...settingsArgs(root, runtimeEnv.GEMINI_API_KEY, { forceSubscription: true }), 'models'], {
    env: runtimeEnv, cwd: root, encoding: 'utf8', timeout: 10_000, killSignal: 'SIGKILL', maxBuffer: 256 * 1024,
  }];
}

const executeModels = promisify(execFile);
export async function queryModels(root = ZYLOS_DIR, { env = process.env, execute = executeModels } = {}) {
  try {
    const { stdout } = await execute(...commandArgs(root, env));
    return stdout;
  } catch (error) { throw classify(error); }
}

export async function loadModelCatalog(root, options) {
  return parseModels(await queryModels(root, options));
}

export function queryModelsSync({ root = ZYLOS_DIR, env = process.env, execute = execFileSync } = {}) {
  try { return execute(...commandArgs(root, env)); }
  catch (error) { throw classify(error); }
}

export function validateOverride({ model, effort }, options) {
  const { effortsByModel } = parseModels(queryModelsSync(options));
  const allowed = Object.hasOwn(effortsByModel, model) ? effortsByModel[model] : null;
  if (!allowed) return { valid: false, message: 'Choose a model from the runtime catalog.' };
  const choices = allowed.length ? allowed : [noEffort];
  return choices.includes(effort) ? true : { valid: false, message: `Supported effort values: ${choices.join(', ')}` };
}

export const modelConfig = Object.freeze({
  zylosConfigKey: key,
  read(root) {
    const current = readConfigStrict(configFile(root));
    return splitModel(current.config?.[key]);
  },
  write(root, field, value, { model, effort } = {}) {
    const file = configFile(root);
    const current = readConfigStrict(file);
    if (current.state === 'error') throw configUnreadable(current.error);
    const saved = splitModel(current.config?.[key]);
    const next = field === 'effort' ? modelId(model ?? saved.model, value) : modelId(value, effort);
    if (!next) throw new Error('Choose a model before saving effort.');
    const result = updateConfigWithLock({ configFile: file, lockFile: `${file}.lock`, update: { set: { [key]: next } } });
    return { changed: result.changed, previous: splitModel(result.previous[key])[field], file, key };
  },
});
