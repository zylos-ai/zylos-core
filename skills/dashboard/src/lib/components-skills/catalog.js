import fs from 'node:fs';
import path from 'node:path';
import { compareVersions } from '../version-utils.js';

// PM2 processes zylos-core itself runs: the apps in templates/pm2/ecosystem.config.cjs and the pm2-logrotate module
// that init and upgrades install (cli/lib/pm2-logrotate.js). They never count as unowned.
export const CORE_SERVICES = Object.freeze(['zylos-dashboard', 'scheduler', 'c4-dispatcher', 'activity-monitor', 'caddy',
  'pm2-logrotate', 'sandbox-gateway']);
// Upgrade check result written by skills/activity-monitor/scripts/upgrade-check.js (format in its references).
export const UPDATE_RESULT_FILE = path.join('activity-monitor', 'upgrade-check-result.json');

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = value => (typeof value === 'string' ? value.trim() : '');

/** First sentence of a skill description, for list rows. */
export function firstSentence(description) {
  const value = text(description).replace(/\s+/g, ' ');
  const match = value.match(/^.*?[.!?。！？](?=\s|$)/u);
  return match ? match[0] : value;
}

export function readComponents(zylosDir) {
  const value = JSON.parse(fs.readFileSync(path.join(zylosDir, '.zylos', 'components.json'), 'utf8'));
  if (!isObject(value)) throw new Error('components.json is not an object');
  return value;
}

/** The last upgrade check result, or null when none was written or it cannot be read. */
export function readUpdateResult(zylosDir) {
  try {
    const value = JSON.parse(fs.readFileSync(path.join(zylosDir, UPDATE_RESULT_FILE), 'utf8'));
    return isObject(value) && isObject(value.components) ? value : null;
  } catch { return null; }
}

export function componentUpdate(version, cachedUpdate) {
  if (!isObject(cachedUpdate)) return null;
  const latest = text(cachedUpdate.latest) || null;
  const order = compareVersions(latest, version, { prerelease: true });
  return { latest, updateAvailable: order === null ? cachedUpdate.updateAvailable === true : order === 1 };
}

export function updatesPayload(result, installed) {
  const components = isObject(result?.components) ? result.components : {};
  const available = [];
  for (const [name, cachedUpdate] of Object.entries(components)) {
    if (!Object.hasOwn(installed, name)) continue;
    const current = text(installed[name]?.version) || null;
    const update = componentUpdate(current, cachedUpdate);
    if (update?.updateAvailable) available.push({ name, current, latest: update.latest });
  }
  return {
    checkedAt: typeof result?.checkedAt === 'string' ? result.checkedAt : null,
    available: available.sort((a, b) => a.name.localeCompare(b.name)),
    failed: Array.isArray(result?.failed) ? result.failed.filter(name => typeof name === 'string') : [],
  };
}

export function componentSkillDir(zylosDir, name, record) {
  return text(record?.skillDir) || path.join(zylosDir, '.claude', 'skills', name);
}

export function componentDataDir(zylosDir, name, record) {
  return text(record?.dataDir) || path.join(zylosDir, 'components', name);
}

export function componentSource(record) {
  const source = isObject(record?.source) ? record.source : {};
  if (text(source.type).startsWith('local-')) return { kind: 'local', path: text(source.path) || null };
  return { kind: 'github', repo: text(source.repo) || text(record?.repo) || null };
}

export function hasServiceStatus(service) {
  return Boolean(text(service?.status));
}

function serviceStatus(frontmatter, serviceName, processes, liveService) {
  if (liveService?.name === serviceName && hasServiceStatus(liveService)) {
    return liveService.status === 'online' ? 'online' : 'stopped';
  }
  const proc = processes.find(item => item?.name === serviceName);
  if (proc) return proc.pm2_env?.status === 'online' ? 'online' : 'stopped';
  return isObject(frontmatter?.lifecycle?.service) ? 'stopped' : 'none';
}

function parsed(parseSkillMd, dir) {
  try { return parseSkillMd(dir); } catch { return null; }
}

export function serviceNameFor(name, frontmatter) {
  return text(frontmatter?.lifecycle?.service?.name) || `zylos-${name}`;
}

async function mapLimit(items, limit, work) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await work(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/**
 * Installed components with their service state, update information and local change count, plus PM2 services and
 * component data directories nobody owns. `readInfo(name)` returns the local change count and any service observation
 * for that component.
 */
export async function componentCatalog({ zylosDir, parseSkillMd, processes, readInfo, updateResult,
  components = readComponents(zylosDir) }) {
  const updates = isObject(updateResult?.components) ? updateResult.components : {};
  const names = Object.keys(components).sort();
  const info = await mapLimit(names, 4, name => readInfo(name).catch(() => null));
  const services = new Set();
  const items = names.map((name, index) => {
    const record = components[name];
    const skill = parsed(parseSkillMd, componentSkillDir(zylosDir, name, record));
    const frontmatter = isObject(skill?.frontmatter) ? skill.frontmatter : {};
    const serviceName = serviceNameFor(name, frontmatter);
    services.add(serviceName);
    const version = text(record?.version) || null;
    const update = componentUpdate(version, updates[name]);
    const status = serviceStatus(frontmatter, serviceName, processes, info[index]?.service);
    return {
      name,
      summary: firstSentence(frontmatter.description),
      version,
      latestVersion: update?.updateAvailable ? update.latest : null,
      updateAvailable: update?.updateAvailable ?? false,
      source: componentSource(record),
      service: { name: status === 'none' ? null : serviceName, status },
      localChanges: info[index]?.localChanges ?? null,
    };
  });
  items.sort((a, b) => Number(b.updateAvailable) - Number(a.updateAvailable) || a.name.localeCompare(b.name));
  const unownedServices = [...new Set(processes.map(item => item?.name).filter(name => typeof name === 'string'))]
    .filter(name => !services.has(name) && !CORE_SERVICES.includes(name)).sort()
    .map(name => ({ name, status: processes.find(item => item?.name === name)?.pm2_env?.status === 'online' ? 'online' : 'stopped' }));
  const componentsDir = path.join(zylosDir, 'components');
  let directories = [];
  try {
    const coreSkills = new Set(['dashboard']);
    directories = fs.readdirSync(componentsDir, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && !Object.hasOwn(components, entry.name) && !coreSkills.has(entry.name))
      .map(entry => ({ name: entry.name, path: path.join(componentsDir, entry.name) }))
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch { /* no components directory */ }
  return { items, unowned: { services: unownedServices, directories } };
}

const SKILL_GROUPS = ['core', 'component', 'custom', 'invalid'];

/**
 * Skill directories under ~/zylos/.claude/skills by origin: core (shipped in the installed package's skills/),
 * component (a components.json skillDir), custom (any other with SKILL.md) and invalid (no SKILL.md).
 */
export function skillCatalog({ zylosDir, packageRoot, parseSkillMd }) {
  const skillsDir = path.join(zylosDir, '.claude', 'skills');
  const coreNames = new Set();
  try {
    for (const entry of fs.readdirSync(path.join(packageRoot, 'skills'), { withFileTypes: true })) {
      if (entry.isDirectory()) coreNames.add(entry.name);
    }
  } catch { /* package without skills */ }
  let components = {};
  try { components = readComponents(zylosDir); } catch { /* none registered */ }
  const owners = new Map(Object.entries(components)
    .map(([name, record]) => [path.resolve(componentSkillDir(zylosDir, name, record)), name]));
  let entries = [];
  try { entries = fs.readdirSync(skillsDir, { withFileTypes: true }); } catch { /* no skills directory */ }
  const items = [];
  for (const entry of entries) {
    const dir = path.join(skillsDir, entry.name);
    let isDirectory = entry.isDirectory();
    if (entry.isSymbolicLink()) { try { isDirectory = fs.statSync(dir).isDirectory(); } catch { isDirectory = false; } }
    if (!isDirectory || entry.name.startsWith('.')) continue;
    const hasSkillMd = fs.existsSync(path.join(dir, 'SKILL.md'));
    const skill = hasSkillMd ? parsed(parseSkillMd, dir) : null;
    const frontmatter = isObject(skill?.frontmatter) ? skill.frontmatter : {};
    const component = owners.get(path.resolve(dir)) ?? null;
    const group = !hasSkillMd ? 'invalid' : coreNames.has(entry.name) ? 'core' : component ? 'component' : 'custom';
    items.push({
      name: entry.name,
      group,
      component: group === 'component' ? component : null,
      summary: firstSentence(frontmatter.description),
      description: text(frontmatter.description),
      version: text(String(frontmatter.version ?? '')) || null,
      path: dir,
    });
  }
  items.sort((a, b) => SKILL_GROUPS.indexOf(a.group) - SKILL_GROUPS.indexOf(b.group) || a.name.localeCompare(b.name));
  const counts = Object.fromEntries(SKILL_GROUPS.map(group => [group, items.filter(item => item.group === group).length]));
  return { items, counts };
}
