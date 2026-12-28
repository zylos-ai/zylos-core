/**
 * Registry utilities
 */

import fs from 'node:fs';
import path from 'node:path';
import { REGISTRY_FILE } from './config.js';
import { fetchRawFile } from './github.js';

// Built-in registry shipped with the zylos package
const BUILTIN_REGISTRY_PATH = path.join(import.meta.dirname, '..', '..', 'registry.json');

// Remote registry location
const REGISTRY_REPO = 'zylos-ai/zylos-registry';
const REGISTRY_PATH = 'registry.json';

/**
 * Load built-in registry bundled with zylos-core.
 * Returns the components object (unwrapped).
 */
function loadBuiltinRegistry() {
  try {
    const data = JSON.parse(fs.readFileSync(BUILTIN_REGISTRY_PATH, 'utf8'));
    return data.components || data;
  } catch {
    return {};
  }
}

/**
 * Load local registry from ~/.zylos/registry.json, merged with built-in.
 * Built-in provides defaults; local file overrides.
 * Returns the components object (unwrapped from version/components structure)
 */
export function loadLocalRegistry() {
  const builtin = loadBuiltinRegistry();
  try {
    const data = JSON.parse(fs.readFileSync(REGISTRY_FILE, 'utf8'));
    const local = data.components || data;
    return { ...builtin, ...local };
  } catch {
    return builtin;
  }
}

/**
 * Load registry with fallback chain:
 * 1. Remote registry (zylos-registry GitHub repo, supports private repos)
 * 2. Local registry (~/.zylos/registry.json) + built-in
 *
 * Returns the components object (unwrapped) and the remote failure category.
 */
export async function loadRegistryWithStatus() {
  // loadLocalRegistry already merges built-in + local file
  const fallback = loadLocalRegistry();

  let content;
  try {
    content = fetchRawFile(REGISTRY_REPO, REGISTRY_PATH);
  } catch {
    return { components: fallback, remoteError: 'request failed' };
  }

  try {
    const parsed = JSON.parse(content);
    const components = parsed.components || parsed;
    if (typeof components === 'object' && !Array.isArray(components)) {
      return { components, remoteError: null };
    }
  } catch {
    // The request succeeded but did not return a usable registry.
  }
  return { components: fallback, remoteError: 'invalid response' };
}

export async function loadRegistry() {
  const { components } = await loadRegistryWithStatus();
  return components;
}
