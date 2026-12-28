import { assertHostProvider } from '../providers.js';
import { ensureSandboxGateway, sandboxGatewayHealth, sandboxGatewayNeeded, stopSandboxGatewayIfIdle } from './gateway-lifecycle.js';
import { lstat, mkdir, readFile, readdir } from 'node:fs/promises';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import path from 'node:path';
import { assertComponentAdmission, withComponentAdmission } from './admission.js';
import { detectConfigLockCapability, updateConfigWithLock } from '../config-lock.js';
import { assertNoUpgrade } from '../upgrade-block.js';
import { previewComponentProfile, readComponentProfile, validateComponentProfile, validateSandboxName } from './profile.js';
import { componentProfilePath, loadPolicy } from './policy.js';
import { reloadSandboxGateway } from './gateway-client.js';
import { componentPm2Environment, readPm2List, restartFromEcosystem, serviceEnvironmentSnapshot } from '../pm2.js';
import { parseSkillMd } from '../skill.js';
import { applyBinLinkChanges, linkBins } from '../bin.js';
import { componentSkillDirectory } from '../components.js';
import { applyCaddyRoutes } from '../caddy.js';
import { ensurePrivateDirectory as ensurePrivateDirectorySync } from './run-record.js';
import { defaultProfile, validIdentifier } from '../../../skills/dashboard/public/js/wb/sandbox-profile.js';

export function reconcilePublicWebRoutes(root, name, operationId) {
  return withComponentAdmission(root, name, () => {
    assertComponentAdmission(root, name, undefined, { operationId });
    let installed;
    try { installed = JSON.parse(readFileSync(path.join(root, '.zylos/components.json'), 'utf8')); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return { success: true, action: 'skipped' };
    }
    if (!Object.hasOwn(installed, name)) return { success: true, action: 'skipped' };
    const profile = readComponentProfile(root, name);
    const dir = componentSkillDirectory(root, name, installed[name]);
    const httpRoutes = parseSkillMd(dir)?.frontmatter?.http_routes;
    return applyCaddyRoutes(name, httpRoutes, { root, profile });
  });
}

async function ensurePrivateDirectory(dir) {
  await mkdir(dir, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
  const info = await lstat(dir);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o777) !== 0o700) {
    throw new Error('Expected an owner-only sandbox directory');
  }
}

async function readJson(file, empty) {
  try { return JSON.parse(await readFile(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return empty; throw error; }
}

export function readDenied(root) {
  return readJson(path.join(root, 'sandbox/denied.json'), { schemaVersion: 1, entries: [] });
}

export function readNetworkErrors(root) {
  return readJson(path.join(root, 'sandbox/network-errors.json'), { schemaVersion: 1, entries: [] });
}

export async function sandboxStatus(root) {
  const dir = path.join(root, 'sandbox/profiles/components');
  const files = await readdir(dir).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const profiles = [];
  for (const file of files.sort()) {
    if (!/^[a-z0-9][a-z0-9._-]{0,95}\.json$/.test(file)) continue;
    const name = file.slice(0, -5);
    try {
      const { enabled } = await loadPolicy(root, name);
      profiles.push({ name, enabled });
    } catch { profiles.push({ name, error: 'INVALID_SANDBOX_PROFILE' }); }
  }
  const gateway = await sandboxGatewayNeeded(root) ? await sandboxGatewayHealth(root) : { status: 'idle' };
  return { gateway, profiles };
}

async function restartOnlineComponent(root, name, pm2) {
  const installed = await readJson(path.join(root, '.zylos/components.json'), {});
  if (!Object.hasOwn(installed, name) || installed[name]?.setupComplete === false) return;
  const dir = installed[name]?.skillDir || path.join(root, '.claude/skills', name);
  const service = parseSkillMd(dir)?.frontmatter.lifecycle?.service;
  if (!service?.entry || (service.type && service.type !== 'pm2')) return;
  const serviceName = service.name || 'zylos-' + name;
  const list = pm2.readPm2List();
  if (!list.some(row => row.name === serviceName && row.pm2_env?.status === 'online')) return;
  const snapshot = serviceEnvironmentSnapshot(list, serviceName);
  pm2.restartFromEcosystem([serviceName], {
    ecosystemPath: path.join(root, 'pm2/ecosystem.config.cjs'),
    replace: true,
    save: true,
    env: componentPm2Environment({ ...process.env, ZYLOS_DIR: root }),
    overrides: { ZYLOS_DIR: root },
    snapshots: new Map([[serviceName, snapshot]]),
    host: true,
  });
}

// Called synchronously inside uninstall's component admission lock. Never start or restart the service here.
export function resetUninstalledProfile(root, name) {
  if (!validIdentifier(name)) return false; // Legacy names outside the profile namespace.
  const file = componentProfilePath(root, name);
  if (!lstatSync(file, { throwIfNoEntry: false })) return false;
  for (const dir of ['sandbox', 'sandbox/profiles', 'sandbox/profiles/components']) {
    ensurePrivateDirectorySync(path.join(root, dir));
  }
  const { enabled, autoUpgrade } = readComponentProfile(root, name);
  const profile = { ...defaultProfile(name), enabled, autoUpgrade };
  const capability = detectConfigLockCapability();
  if (!capability) throw new Error('Sandbox profile write lock is unavailable');
  updateConfigWithLock({ configFile: file, lockFile: file + '.lock', update: { set: profile } }, { capability });
  return true;
}

function restoreHostCommands(root, name, capability, saveProfile) {
  const registry = path.join(root, '.zylos/components.json');
  const readComponents = () => JSON.parse(readFileSync(registry, 'utf8'));
  const registration = entries => {
    if (!Object.hasOwn(entries, name)) throw new Error('Component is not installed');
    return entries[name];
  };
  const components = readComponents();
  const previous = registration(components);
  const directory = componentSkillDirectory(root, name, previous);
  const declared = parseSkillMd(directory)?.frontmatter?.bin;
  if (!declared) return saveProfile();
  const skillDir = realpathSync(directory);

  const created = [];
  const writeRegistration = entry => updateConfigWithLock({
    configFile: registry, lockFile: registry + '.lock', update: { set: { [name]: entry } },
  }, { capability });
  let replacement;
  try {
    const bin = linkBins(skillDir, declared, {
      binDir: path.join(root, 'bin'), exclusive: true, created, components,
    });
    if (bin) {
      replacement = { ...previous, bin };
      writeRegistration(replacement);
    }
    saveProfile();
  } catch (error) {
    // A helper may exit after saving. Read the profile before undoing the
    // commands so its actual mode and the host links remain consistent.
    if (readComponentProfile(root, name).enabled) {
      if (replacement && isDeepStrictEqual(registration(readComponents()), replacement)) writeRegistration(previous);
      applyBinLinkChanges(root, skillDir, created);
    }
    throw error;
  }
}

export async function updateSandboxProfile(root, name, changes, {
  reload = reloadSandboxGateway,
  ensure = ensureSandboxGateway,
  needed = sandboxGatewayNeeded,
  health = sandboxGatewayHealth,
  stopIfIdle = stopSandboxGatewayIfIdle,
  reconcile = reconcilePublicWebRoutes,
  pm2 = { readPm2List, restartFromEcosystem },
} = {}) {
  validateSandboxName(name);
  assertComponentAdmission(root, name);
  assertNoUpgrade({ zylosDir: root });
  const file = componentProfilePath(root, name);
  for (const dir of ['sandbox', 'sandbox/profiles', 'sandbox/profiles/components']) {
    await ensurePrivateDirectory(path.join(root, dir));
  }
  const capability = detectConfigLockCapability();
  if (!capability) throw new Error('Sandbox profile write lock is unavailable');
  withComponentAdmission(root, name, () => {
    assertComponentAdmission(root, name);
    assertNoUpgrade({ zylosDir: root });
    let existing;
    let defaults;
    try { existing = readComponentProfile(root, name); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      let installed;
      try { installed = JSON.parse(readFileSync(path.join(root, '.zylos/components.json'), 'utf8')); }
      catch (error) {
        if (error.code !== 'ENOENT') throw error;
        throw new Error('Component is not installed');
      }
      if (!Object.hasOwn(installed, name)) throw new Error('Component is not installed');
      const { skillDir } = installed[name] ?? {};
      defaults = previewComponentProfile(root, name, skillDir || path.join(root, '.claude/skills', name)).profile;
    }
    // Read-modify-write commands must derive their patch under the same admission lock as the save.
    if (typeof changes === 'function') changes = changes(existing ?? defaults);
    if (changes.enabled === true) {
      let installed = {};
      try { installed = JSON.parse(readFileSync(path.join(root, '.zylos/components.json'), 'utf8')); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (Object.hasOwn(installed, name)) {
        const directory = componentSkillDirectory(root, name, installed[name]);
        assertHostProvider(parseSkillMd(directory)?.frontmatter);
      }
    }
    const profile = validateComponentProfile({ ...(existing ?? defaults), ...changes }, { root, name, checkPublicWeb: true });
    const set = Object.fromEntries(Object.keys(changes).map(key => [key, profile[key]]));
    const setIfAbsent = defaults && Object.fromEntries(Object.entries(defaults).filter(([key]) => !Object.hasOwn(set, key)));
    const saveProfile = () => updateConfigWithLock({
      configFile: file, lockFile: file + '.lock', update: { set, ...(setIfAbsent ? { setIfAbsent } : {}) },
    }, { capability });
    if (existing?.enabled && !profile.enabled) {
      restoreHostCommands(root, name, capability, saveProfile);
    } else {
      saveProfile();
    }
  });
  const saved = await loadPolicy(root, name);
  let result;
  if (saved.enabled) {
    await ensure(root);
    result = await reload(root, 'component:' + name);
  } else if (await needed(root) || (await health(root)).status === 200) {
    result = await reload(root, 'component:' + name);
  } else {
    result = { status: 200, ok: true };
  }
  let caddy;
  if (Object.hasOwn(changes, 'enabled') || Object.hasOwn(changes, 'publicWeb')) {
    try { caddy = await reconcile(root, name); }
    catch (error) { caddy = { success: false, error: error.message }; }
  }
  if (result.status === 200 && Object.hasOwn(changes, 'enabled')) {
    await restartOnlineComponent(root, name, pm2);
    if (!saved.enabled) await stopIfIdle(root);
  }
  return { profile: saved, ...result, ...(caddy && { caddy }) };
}
