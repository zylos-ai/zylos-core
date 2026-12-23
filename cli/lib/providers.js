import fs from 'node:fs';
import path from 'node:path';
import { ZYLOS_DIR } from './config.js';
import { loadComponents, componentSkillDirectory } from './components.js';
import { parseSkillMd } from './skill.js';
import { spawnSync } from 'node:child_process';
import { configLockArgs, detectConfigLockCapability } from './config-lock.js';
import { updateConfigStore } from './config-store.js';

export const CAPABILITIES = Object.freeze(['stt', 'tts', 'infer']);
export const PROVIDER_HOST_MESSAGE = 'Provider components in this version must be installed on the host. Install without --sandbox.';

export function validateProvides(frontmatter) {
  if (!frontmatter || !Object.hasOwn(frontmatter, 'provides')) return null;
  const declaration = frontmatter.provides;
  const invalid = message => {
    throw Object.assign(new Error('Invalid provides declaration: ' + message), { code: 'INVALID_PROVIDES' });
  };
  if (!declaration || typeof declaration !== 'object' || Array.isArray(declaration)) invalid('expected a mapping');
  if (declaration.protocol !== 1) invalid('protocol must be 1');
  const target = typeof declaration.target === 'string' && /^(localhost|127\.0\.0\.1):(\d{1,5})$/.exec(declaration.target);
  if (!target || Number(target[2]) < 1 || Number(target[2]) > 65535) invalid('target must be localhost:<port> or 127.0.0.1:<port>');
  const capabilities = declaration.capabilities;
  if (!Array.isArray(capabilities) || !capabilities.length ||
      capabilities.some(name => !CAPABILITIES.includes(name)) ||
      new Set(capabilities).size !== capabilities.length) {
    invalid('capabilities must be a non-empty list of distinct supported capability names (stt, tts, infer)');
  }
  return { protocol: declaration.protocol, target: declaration.target, capabilities };
}

export function readProvides(directory) {
  if (!directory) return null;
  const file = path.join(directory, 'SKILL.md');
  if (!fs.existsSync(file)) return null;
  const source = fs.readFileSync(file, 'utf8');
  try {
    return validateProvides(parseSkillMd(directory, { strict: true })?.frontmatter);
  } catch (error) {
    // Preserve legacy parsing for ordinary components, while rejecting malformed
    // provider declarations even when the YAML parser cannot return a mapping.
    if (error.code === 'INVALID_PROVIDES' || /^provides\s*:/m.test(source)) throw error;
    return null;
  }
}

export function assertHostProvider(frontmatter) {
  if (frontmatter && Object.hasOwn(frontmatter, 'provides')) {
    throw Object.assign(new Error(PROVIDER_HOST_MESSAGE), {
      code: 'PROVIDER_HOST_REQUIRED',
    });
  }
}

function registryFile(root) {
  return path.join(root, '.zylos/providers.json');
}

function readRegistry(root) {
  let registry;
  try { registry = JSON.parse(fs.readFileSync(registryFile(root), 'utf8')); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    registry = {};
  }
  if (!registry || typeof registry !== 'object' || Array.isArray(registry)) throw new Error('Invalid providers.json');
  for (const capability of CAPABILITIES) {
    registry[capability] ??= [];
    if (!Array.isArray(registry[capability]) || registry[capability].some(entry =>
      !entry || typeof entry.component !== 'string')) throw new Error('Invalid providers.json: ' + capability);
  }
  return registry;
}

export function listProviders(root = ZYLOS_DIR) {
  const registry = readRegistry(root);
  const installed = loadComponents(path.join(root, '.zylos/components.json'));
  return Object.fromEntries(CAPABILITIES.map(capability => [capability,
    registry[capability].filter(({ component }) => Object.hasOwn(installed, component) &&
      fs.existsSync(componentSkillDirectory(root, component, installed[component]))) ]));
}

function modifyRegistry(change, commit = () => {}) {
  const file = registryFile(ZYLOS_DIR);
  const capability = detectConfigLockCapability();
  if (!capability) throw new Error('Provider registry lock is unavailable');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const fd = fs.openSync(file + '.lock', 'a', 0o600);
  try {
    // The inherited descriptor shares the lock with this process until close.
    const args = capability.backend === 'linux-flock'
      ? ['--exclusive', '--conflict-exit-code', '75', '--timeout', '5', '3']
      : configLockArgs(capability, 5000, [process.execPath, '-e', '']);
    const child = spawnSync(capability.executable, args, {
      stdio: ['ignore', 'ignore', 'pipe', fd],
    });
    if (child.status !== 0) throw new Error('Cannot acquire provider registry lock');
    const registry = readRegistry(ZYLOS_DIR);
    const before = structuredClone(registry);
    change(registry);
    const changed = JSON.stringify(registry) !== JSON.stringify(before);
    if (changed) updateConfigStore(file, { set: registry });
    try {
      commit();
    } catch (error) {
      if (changed) updateConfigStore(file, { set: before });
      throw error;
    }
  } finally {
    fs.closeSync(fd);
  }
}

export function registerProvider(component, declaration, commit = () => {}) {
  if (!declaration) {
    const registry = readRegistry(ZYLOS_DIR);
    if (!CAPABILITIES.some(capability => registry[capability].some(entry => entry.component === component))) {
      commit();
      return;
    }
  }
  modifyRegistry(registry => {
    for (const capability of CAPABILITIES) {
      const entries = registry[capability];
      if (declaration?.capabilities.includes(capability)) {
        if (!entries.some(entry => entry.component === component)) entries.push({ component });
      } else {
        registry[capability] = entries.filter(entry => entry.component !== component);
      }
    }
  }, commit);
}

export function setDefaultProvider(capability, component) {
  if (!CAPABILITIES.includes(capability)) throw new Error('Unknown capability: ' + capability);
  if (capability === 'infer') throw new Error('Infer providers use registration order');
  modifyRegistry(registry => {
    if (!listProviders()[capability].some(entry => entry.component === component)) {
      throw new Error(component + ' is not an installed provider for ' + capability);
    }
    const entries = registry[capability];
    const index = entries.findIndex(entry => entry.component === component);
    entries.unshift(...entries.splice(index, 1));
  });
}
