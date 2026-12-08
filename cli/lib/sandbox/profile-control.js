import { lstat, mkdir, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { assertComponentAdmission, withComponentAdmission } from './admission.js';
import { detectConfigLockCapability, updateConfigWithLock } from '../config-lock.js';
import { previewComponentProfile, validateComponentProfile, validateSandboxName } from './profile.js';
import { componentProfilePath, loadPolicy } from './policy.js';
import { gatewayRequest, reloadSandboxGateway } from './gateway-client.js';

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
  return { gateway: await gatewayRequest(root, 'GET', '/admin/health'), profiles };
}

export async function updateSandboxProfile(root, name, changes) {
  validateSandboxName(name);
  assertComponentAdmission(root, name);
  const file = componentProfilePath(root, name);
  for (const dir of ['sandbox', 'sandbox/profiles', 'sandbox/profiles/components']) {
    await ensurePrivateDirectory(path.join(root, dir));
  }
  let existing;
  let defaults;
  try { existing = await loadPolicy(root, name); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const installed = await readJson(path.join(root, '.zylos/components.json'), {});
    if (!Object.hasOwn(installed, name)) throw new Error('Component is not installed');
    const { skillDir } = installed[name] ?? {};
    defaults = previewComponentProfile(root, name, skillDir || path.join(root, '.claude/skills', name)).profile;
  }

  const profile = validateComponentProfile({ ...(existing ?? defaults), ...changes }, { root, name });
  const set = Object.fromEntries(Object.keys(changes).map(key => [key, profile[key]]));
  const setIfAbsent = defaults && Object.fromEntries(Object.entries(defaults).filter(([key]) => !Object.hasOwn(set, key)));
  const capability = detectConfigLockCapability();
  if (!capability) throw new Error('Sandbox profile write lock is unavailable');
  withComponentAdmission(root, name, () => {
    assertComponentAdmission(root, name);
    updateConfigWithLock({
      configFile: file, lockFile: file + '.lock', update: { set, ...(setIfAbsent ? { setIfAbsent } : {}) },
    }, { capability });
  });
  return { profile: await loadPolicy(root, name), ...(await reloadSandboxGateway(root, 'component:' + name)) };
}
