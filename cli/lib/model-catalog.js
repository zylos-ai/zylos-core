import { readFileSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { atomicJson, curlJsonRequest, lockCache } from './upstreams.js';
import { compareSemver, parseSemver } from './semver.js';

import { SUPPORTED_RUNTIMES } from './runtime/descriptors.js';

const allowedEfforts = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const priceFields = ['input', 'output', 'cacheRead', 'cacheCreation'];
const modelKey = /^[A-Za-z0-9._\[\]-]{1,100}$/u;
const version = /^\d+\.\d+\.\d+$/u;
const date = /^\d{4}-\d{2}-\d{2}$/u;

function check(condition, path, rule) {
  if (!condition) throw new Error(`${path}: ${rule}`);
}

function checkObject(value, path) {
  check(value !== null && typeof value === 'object' && !Array.isArray(value), path, 'expected an object');
}

function object(value, path, required) {
  checkObject(value, path);
  for (const key of required) {
    check(Object.hasOwn(value, key), `${path}.${key}`, 'required field');
  }
}

function nonemptyString(value, path) {
  check(typeof value === 'string' && value.trim().length > 0, path, 'expected a nonempty string');
}

function validDate(value) {
  if (typeof value !== 'string' || !date.test(value) || value.length !== 10) return false;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function checkKey(value, path) {
  check(
    typeof value === 'string' && modelKey.test(value) && value === value.trim(),
    path,
    'expected 1–100 ASCII letters, digits, dots, underscores, brackets or hyphens',
  );
}

function validateRates(price, path) {
  for (const key of priceFields) {
    check(
      Number.isFinite(price[key]) && price[key] >= 0 && price[key] <= 1000,
      `${path}.${key}`,
      'expected a rate between 0 and 1000',
    );
  }
}

function validatePriceMap(prices, path) {
  checkObject(prices, path);
  return Object.fromEntries(Object.entries(prices).map(([key, price]) => {
    const pricePath = `${path}[${JSON.stringify(key)}]`;
    checkKey(key, pricePath);
    object(price, pricePath, priceFields);
    validateRates(price, pricePath);

    const result = pick(price, priceFields);
    if (Object.hasOwn(price, 'fastModeMultiplier')) {
      check(
        Number.isFinite(price.fastModeMultiplier) && price.fastModeMultiplier >= 1 && price.fastModeMultiplier <= 100,
        `${pricePath}.fastModeMultiplier`,
        'expected a multiplier between 1 and 100',
      );
      result.fastModeMultiplier = price.fastModeMultiplier;
    }

    if (Object.hasOwn(price, 'longContext')) {
      const longPath = `${pricePath}.longContext`;
      object(price.longContext, longPath, ['inputTokenThreshold', ...priceFields]);
      check(
        Number.isInteger(price.longContext.inputTokenThreshold) && price.longContext.inputTokenThreshold > 0,
        `${longPath}.inputTokenThreshold`,
        'expected a positive integer',
      );
      validateRates(price.longContext, longPath);
      result.longContext = pick(price.longContext, ['inputTokenThreshold', ...priceFields]);
    }
    return [key, result];
  }));
}

function validateModels(models, path) {
  check(Array.isArray(models), path, 'expected an array');

  const ids = new Set();
  return models.map((model, index) => {
    const modelPath = `${path}[${index}]`;
    const sourceFields = ['efforts', 'defaultEffort', 'contextWindow'];
    const modelFields = ['id', 'displayName', ...sourceFields, 'minRuntimeVersion', 'deprecated', 'sources'];
    object(model, modelPath, modelFields);
    checkKey(model.id, `${modelPath}.id`);
    check(!ids.has(model.id), `${modelPath}.id`, `duplicate ID ${model.id}`);
    ids.add(model.id);

    check(
      model.displayName === null ||
        (typeof model.displayName === 'string' && [...model.displayName].length >= 1 && [...model.displayName].length <= 100),
      `${modelPath}.displayName`,
      'expected null or a string of 1–100 characters',
    );
    check(Array.isArray(model.efforts), `${modelPath}.efforts`, 'expected an array');
    for (const [effortIndex, effort] of model.efforts.entries()) {
      check(allowedEfforts.includes(effort), `${modelPath}.efforts[${effortIndex}]`, 'unsupported effort');
    }
    check(
      model.defaultEffort === null || model.efforts.includes(model.defaultEffort),
      `${modelPath}.defaultEffort`,
      'expected null or one of the listed efforts',
    );
    check(
      model.contextWindow === null ||
        (Number.isInteger(model.contextWindow) && model.contextWindow >= 1 && model.contextWindow <= 10_000_000),
      `${modelPath}.contextWindow`,
      'expected null or an integer between 1 and 10000000',
    );
    check(
      model.minRuntimeVersion === null ||
        (typeof model.minRuntimeVersion === 'string' && version.test(model.minRuntimeVersion) &&
          model.minRuntimeVersion === model.minRuntimeVersion.trim()),
      `${modelPath}.minRuntimeVersion`,
      'expected null or a version in x.y.z format',
    );
    check(typeof model.deprecated === 'boolean', `${modelPath}.deprecated`, 'expected a boolean');
    object(model.sources, `${modelPath}.sources`, sourceFields);
    for (const field of sourceFields) nonemptyString(model.sources[field], `${modelPath}.sources.${field}`);
    return { ...pick(model, modelFields), efforts: [...model.efforts], sources: pick(model.sources, sourceFields) };
  });
}

function pick(value, keys) {
  return Object.fromEntries(keys.map(key => [key, value[key]]));
}

export function validateCatalog(catalog) {
  object(catalog, 'models.json', ['schemaVersion', 'revision', 'updatedAt', 'runtimes']);
  check(catalog.schemaVersion === 1, 'schemaVersion', 'expected 1');
  check(Number.isInteger(catalog.revision) && catalog.revision > 0, 'revision', 'expected a positive integer');
  check(validDate(catalog.updatedAt), 'updatedAt', 'expected a valid date in YYYY-MM-DD format');
  object(catalog.runtimes, 'runtimes', SUPPORTED_RUNTIMES);

  const runtimes = {};
  for (const name of SUPPORTED_RUNTIMES) {
    const runtime = catalog.runtimes[name];
    const path = `runtimes.${name}`;
    object(runtime, path, ['models', 'pricing', 'pricingSources']);
    const models = validateModels(runtime.models, `${path}.models`);
    const pricing = validatePriceMap(runtime.pricing, `${path}.pricing`);
    const entry = runtimes[name] = { models, pricing };

    if (Object.hasOwn(runtime, 'serviceTiers')) {
      const tiersPath = `${path}.serviceTiers`;
      object(runtime.serviceTiers, tiersPath, ['priority']);
      entry.serviceTiers = { priority: validatePriceMap(runtime.serviceTiers.priority, `${tiersPath}.priority`) };
    }

    check(
      Array.isArray(runtime.pricingSources) && runtime.pricingSources.length > 0,
      `${path}.pricingSources`,
      'expected at least one source',
    );
    for (const [index, source] of runtime.pricingSources.entries()) {
      nonemptyString(source, `${path}.pricingSources[${index}]`);
    }
    entry.pricingSources = [...runtime.pricingSources];
  }
  return { schemaVersion: 1, revision: catalog.revision, updatedAt: catalog.updatedAt, runtimes };
}

function freezeCatalog(object) {
  for (const value of Object.values(object)) {
    if (value && typeof value === 'object') freezeCatalog(value);
  }
  return Object.freeze(object);
}

export const snapshot = freezeCatalog(validateCatalog(JSON.parse(
  readFileSync(new URL('./model-catalog/models.json', import.meta.url), 'utf8'),
)));

const cachedCatalogs = new Map();
const defaultRoot = () => process.env.ZYLOS_DIR || path.join(os.homedir(), 'zylos');
const catalogUrl = 'https://zylos.ai/models.json';
const emptyRates = Object.freeze({});

function cacheFile(zylosDir) {
  return path.resolve(zylosDir, '.zylos', 'model-catalog-cache.json');
}

function fileSignature(file) {
  try {
    const { dev, ino, size, mtimeMs, ctimeMs } = statSync(file);
    return [dev, ino, size, mtimeMs, ctimeMs].join(':');
  } catch {
    return null;
  }
}

function readCache(file) {
  const signature = fileSignature(file);
  const previous = cachedCatalogs.get(file);
  if (signature && previous?.signature === signature) return previous.cache;

  cachedCatalogs.delete(file);
  if (!signature) return null;
  try {
    const { schemaVersion, catalog, etag } = JSON.parse(readFileSync(file, 'utf8'));
    if (schemaVersion !== 1 ||
        (etag !== undefined && (typeof etag !== 'string' || /[\r\n]/.test(etag)))) return null;
    const cache = { schemaVersion, catalog: freezeCatalog(validateCatalog(catalog)), etag };
    if (fileSignature(file) === signature) cachedCatalogs.set(file, { signature, cache });
    return cache;
  } catch {
    return null;
  }
}

function preferredCatalog(cache) {
  return cache?.catalog.revision > snapshot.revision ? cache.catalog : snapshot;
}

export function currentCatalog({ zylosDir = defaultRoot() } = {}) {
  return preferredCatalog(readCache(cacheFile(zylosDir)));
}

export async function refreshCatalog({ zylosDir = defaultRoot(), timeoutMs = 5000, fetch = curlJsonRequest } = {}) {
  const file = cacheFile(zylosDir);
  let revision = preferredCatalog(readCache(file)).revision;
  let unlock;
  let reason = 'lock_error';
  try {
    unlock = await lockCache({
      dir: path.dirname(file),
      lock: file + '.lock',
      recovery: file + '.recovery',
    }, timeoutMs + 1000);

    const cache = readCache(file);
    revision = preferredCatalog(cache).revision;
    reason = 'network';
    const { status, headers, body } = await fetch(catalogUrl, cache?.etag, { deadline: Date.now() + timeoutMs });
    if (status === 304) return { status: 'unchanged', revision };
    if (status !== 200) return { status: 'failed', revision, reason: `http_${status}` };

    reason = 'invalid';
    const catalog = validateCatalog(JSON.parse(body.toString()));
    if (catalog.revision <= revision) return { status: 'unchanged', revision };
    reason = 'write_error';
    atomicJson(file, { schemaVersion: 1, catalog, etag: headers.get('etag') || undefined });
    return { status: 'updated', revision: catalog.revision };
  } catch (error) {
    if (error.code === 'UPSTREAM_LOCK_TIMEOUT') reason = 'lock_timeout';
    return { status: 'failed', revision, reason };
  } finally {
    unlock?.();
  }
}

export function modelsFor(runtimeId, catalog = currentCatalog()) {
  return Object.hasOwn(catalog.runtimes, runtimeId) ? catalog.runtimes[runtimeId].models : [];
}

export function modelEntry(runtimeId, modelId, catalog) {
  return modelsFor(runtimeId, catalog).find(({ id }) => id === modelId) ?? null;
}

export function pricingFor(runtimeId, catalog = currentCatalog()) {
  const data = Object.hasOwn(catalog.runtimes, runtimeId) ? catalog.runtimes[runtimeId] : null;
  return { pricing: data?.pricing ?? emptyRates, serviceTiers: data?.serviceTiers ?? emptyRates };
}

export function effortsFor(runtimeId, modelId, fallback, catalog) {
  return modelEntry(runtimeId, modelId, catalog)?.efforts ?? fallback;
}

export function effectiveEffort(runtimeId, modelId, saved, runtimeDefault, fallback, catalog) {
  const entry = modelEntry(runtimeId, modelId, catalog);
  const efforts = entry?.efforts ?? fallback;
  return [saved, runtimeDefault, entry?.defaultEffort].find(value => efforts.includes(value)) ?? efforts[0] ?? null;
}

export function requiredRuntimeVersion(entry, installedVersion) {
  const required = parseSemver(entry?.minRuntimeVersion);
  const actual = parseSemver(installedVersion);
  return required && actual && compareSemver(required, actual) > 0 ? entry.minRuntimeVersion : null;
}

export function modelSelectionError(entry, installedVersion, currentModel) {
  if (!entry || entry.id === currentModel) return null;
  if (entry.deprecated) return 'This model has been deprecated. Choose another model.';
  const required = requiredRuntimeVersion(entry, installedVersion);
  return required ? `This model requires runtime version ${required} or later.` : null;
}
