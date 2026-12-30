import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJsonBody, sendCommandJson, sendJson } from '../http.js';
import { isSameOriginRequest } from '../request-origin.js';
import { listErrorBody, parseListQuery } from '../list-query.js';
import {
  componentCatalog, componentDataDir, componentSkillDir, componentSource, componentUpdate, readComponents, readUpdateResult,
  hasServiceStatus, skillCatalog, updatesPayload,
} from './catalog.js';
import { InstructionInputError, registeredComponentName, uninstallInstruction, upgradeInstruction } from './instructions.js';

const UPGRADE_CHECK_SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)),
  '..', '..', '..', '..', 'activity-monitor', 'scripts', 'upgrade-check.js');
const MAX_CHANGELOG = 20000;

// Fixed sentences for failures; the child's own output goes to the service log only.
const FAILURES = {
  component_info_failed: 'Could not read the component information.',
  upgrade_preview_failed: 'Could not prepare the upgrade preview.',
  uninstall_preview_failed: 'Could not prepare the uninstall preview.',
  update_check_failed: 'The update check did not finish.',
  components_unreadable: 'Could not read the installed components.',
};

/**
 * The password session and admin API keys may use these routes (another machine's Dashboard reaches them through
 * the fleet with the admin key saved at registration). Read keys are refused here; custom keys never get past the
 * API key gate. Writes from the password session must also come from this Dashboard's own origin.
 */
export function componentRouteAccess(req, auth) {
  const context = auth.resolveAuthContext(req);
  if (!context) return { status: 401, error: 'authentication_required' };
  if (context.kind === 'api' && context.scope === 'admin') return null;
  if (context.kind !== 'cookie') return { status: 403, error: 'insufficient_scope', required: 'admin' };
  if (req.method !== 'GET' && !isSameOriginRequest(req)) return { status: 403, error: 'same_origin_required' };
  return null;
}

function matchRoute(pathname) {
  if (pathname === '/api/skills') return { route: 'skills' };
  if (pathname === '/api/components') return { route: 'list' };
  if (pathname === '/api/components/updates') return { route: 'updates' };
  if (pathname === '/api/components/updates/check') return { route: 'updates-check' };
  const match = pathname.match(/^\/api\/components\/([^/]+)(?:\/(upgrade-preview|uninstall-preview|upgrade|uninstall))?$/);
  if (!match) return null;
  let name;
  try { name = decodeURIComponent(match[1]); } catch { name = null; }
  return { route: match[2] ?? 'detail', name };
}

const METHODS = {
  skills: 'GET', list: 'GET', updates: 'GET', 'updates-check': 'POST', detail: 'GET',
  'upgrade-preview': 'GET', 'uninstall-preview': 'GET', upgrade: 'POST', uninstall: 'POST',
};

const isoTime = ms => (Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null);

function serviceDetails(name, status, uptime) {
  const online = status === 'online';
  return { name, status: online ? 'online' : 'stopped', uptimeSince: online ? isoTime(uptime) : null };
}

function fail(res, status, code) {
  sendJson(res, status, { error: code, message: FAILURES[code] ?? code });
}

/** Dependencies for handleComponentRoutes; `execute`, `loadCore` and the readers are replaceable in tests. */
export function createComponentRoutes({ auth, zylosDir, loadCore, readProcesses, sendToOrigin,
  execute = promisify(execFile), env = process.env, log = message => console.error(message),
  upgradeCheckScript = UPGRADE_CHECK_SCRIPT }) {
  // `loadCore` resolves { packageRoot, parseSkillMd } once, on the first request that reaches a handler.
  let packageRoot, parseSkillMd, coreLoad = null;
  async function ensureCore() {
    coreLoad ??= loadCore().catch(error => { coreLoad = null; throw error; });
    ({ packageRoot, parseSkillMd } = await coreLoad);
  }
  const childEnv = { ...env, ZYLOS_DIR: zylosDir };
  delete childEnv.ZYLOS_SESSION_GROUP;

  async function runJson(file, argv, timeout, code) {
    let stdout, error;
    try { ({ stdout } = await execute(file, argv, { env: childEnv, timeout, maxBuffer: 4 * 1024 * 1024 })); }
    catch (thrown) { error = thrown; stdout = thrown?.stdout; }
    let value = null;
    try { value = JSON.parse(String(stdout ?? '')); } catch { value = null; }
    if (error || value === null || typeof value !== 'object') {
      log(`[dashboard] ${code}: ${[error?.message, error?.stderr, value ? '' : stdout].filter(Boolean).join('\n')}`);
      return { ok: false, value };
    }
    return { ok: true, value };
  }

  const info = name => runJson('zylos', ['info', name, '--json'], 20000, 'component_info_failed');
  const uninstallPreview = async name => {
    const result = await runJson('zylos', ['uninstall', name, '--check', '--json'], 20000, 'uninstall_preview_failed');
    if (!result.ok || result.value.action !== 'uninstall_check' || result.value.error) return null;
    const value = result.value;
    const dependents = Array.isArray(value.dependents) ? value.dependents.filter(item => typeof item === 'string') : [];
    return {
      name, version: value.version ?? null, service: value.service ?? null, skillDir: value.skillDir ?? null,
      dataDir: value.dataDir ?? null, bin: value.bin ?? null, dependents, canConfirm: dependents.length === 0,
    };
  };

  function declaredService(name) {
    try {
      const service = parseSkillMd(componentSkillDir(zylosDir, name, readComponents(zylosDir)[name]))?.frontmatter?.lifecycle?.service;
      return service !== null && typeof service === 'object';
    } catch { return false; }
  }

  async function processes() {
    try { return (await readProcesses()) ?? []; } catch { return []; }
  }

  async function detailService(name, service) {
    const serviceName = service?.name ?? null;
    if (hasServiceStatus(service)) return serviceDetails(serviceName, service.status, service.uptime);

    const proc = (await processes()).find(item => item?.name === serviceName);
    if (proc) return serviceDetails(serviceName, proc.pm2_env?.status, proc.pm2_env?.pm_uptime);
    return declaredService(name)
      ? { name: serviceName, status: 'stopped', uptimeSince: null }
      : { name: null, status: 'none', uptimeSince: null };
  }

  function components(res) {
    try { return readComponents(zylosDir); }
    catch (error) { log(`[dashboard] components_unreadable: ${error.message}`); fail(res, 503, 'components_unreadable'); return null; }
  }

  function readUpdates() {
    let installed = {};
    try { installed = readComponents(zylosDir); } catch { /* The last check metadata is still available. */ }
    return updatesPayload(readUpdateResult(zylosDir), installed);
  }

  function registered(res, registry, name) {
    try { return registeredComponentName(registry, name); }
    catch { sendJson(res, 404, { error: 'unknown_component', message: 'This component is not installed.' }); return null; }
  }

  // The check script prints nothing; its result is the file it writes.
  async function checkUpdates() {
    let stdout, error;
    try { ({ stdout } = await execute(process.execPath, [upgradeCheckScript, '--no-notify'],
      { env: childEnv, timeout: 300000, maxBuffer: 1024 * 1024 })); }
    catch (thrown) { error = thrown; stdout = thrown?.stdout; }
    if (error) log(`[dashboard] update_check_failed: ${[error.message, error.stderr, stdout].filter(Boolean).join('\n')}`);
    return { ok: !error };
  }
  let inFlight = null;
  const sharedCheck = () => (inFlight ??= checkUpdates().finally(() => { inFlight = null; }));

  return async function handleComponentRoutes(req, res, url) {
    const matched = matchRoute(url.pathname);
    if (!matched) return false;
    const denied = componentRouteAccess(req, auth);
    if (denied) { const { status, ...body } = denied; sendJson(res, status, body); return true; }
    if (req.method !== METHODS[matched.route]) { sendJson(res, 405, { error: 'method_not_allowed' }); return true; }
    if (req.method === 'GET') {
      try { parseListQuery(matched.route === 'skills' ? 'skills' : 'components', url.searchParams, { paging: false }); }
      catch (error) {
        if (!error.statusCode) throw error;
        sendJson(res, error.statusCode, listErrorBody(error));
        return true;
      }
    }

    await ensureCore();

    if (matched.route === 'skills') {
      const { items, counts } = skillCatalog({ zylosDir, packageRoot, parseSkillMd });
      sendJson(res, 200, { items, nextCursor: null, counts });
      return true;
    }
    if (matched.route === 'updates') {
      sendJson(res, 200, readUpdates());
      return true;
    }
    if (matched.route === 'updates-check') {
      const result = await sharedCheck();
      if (!result.ok) { fail(res, 502, 'update_check_failed'); return true; }
      sendJson(res, 200, { ok: true, ...readUpdates() });
      return true;
    }

    const registry = components(res);
    if (!registry) return true;

    if (matched.route === 'list') {
      const updateResult = readUpdateResult(zylosDir);
      const catalog = await componentCatalog({
        zylosDir, parseSkillMd, processes: await processes(), updateResult, components: registry,
        readInfo: async name => {
          const result = await info(name);
          if (!result.ok) return null;
          const { changes, service } = result.value;
          return {
            localChanges: changes && Number.isInteger(changes.modified) && Number.isInteger(changes.deleted)
              ? changes.modified + changes.deleted : null,
            service: result.value.name === name ? service : null,
          };
        },
      });
      sendJson(res, 200, { items: catalog.items, nextCursor: null, unowned: catalog.unowned, updates: updatesPayload(updateResult, registry) });
      return true;
    }

    const name = registered(res, registry, matched.name);
    if (!name) return true;
    const record = registry[name];

    if (matched.route === 'detail') {
      const result = await info(name);
      if (!result.ok || result.value.name !== name) { fail(res, 502, 'component_info_failed'); return true; }
      const value = result.value;
      const dependents = Object.keys(registry).filter(other => other !== name).filter(other => {
        try {
          const deps = parseSkillMd(componentSkillDir(zylosDir, other, registry[other]))?.frontmatter?.dependencies;
          return Array.isArray(deps) && deps.includes(name);
        } catch { return false; }
      }).sort();
      const update = readUpdateResult(zylosDir)?.components?.[name] ?? null;
      sendJson(res, 200, {
        name,
        version: value.version ?? null,
        description: typeof value.description === 'string' ? value.description : '',
        source: componentSource(record),
        installedAt: value.installedAt ?? null,
        upgradedAt: value.upgradedAt ?? null,
        dependencies: Array.isArray(value.dependencies) ? value.dependencies.filter(item => typeof item === 'string') : [],
        dependents,
        skillDir: value.skillDir ?? componentSkillDir(zylosDir, name, record),
        dataDir: value.dataDir ?? componentDataDir(zylosDir, name, record),
        service: await detailService(name, value.service),
        changes: value.changes && typeof value.changes === 'object'
          ? { modified: value.changes.modified ?? 0, added: value.changes.added ?? 0, deleted: value.changes.deleted ?? 0 } : null,
        update: componentUpdate(value.version, update),
      });
      return true;
    }

    if (matched.route === 'upgrade-preview') {
      const result = await runJson('zylos', ['upgrade', name, '--check', '--json', '--skip-eval'], 120000, 'upgrade_preview_failed');
      const value = result.value;
      if (!result.ok || value.action !== 'check' || value.success !== true) { fail(res, 502, 'upgrade_preview_failed'); return true; }
      const files = list => (Array.isArray(list) ? list.filter(item => typeof item === 'string') : []);
      sendJson(res, 200, {
        name,
        current: value.current ?? null,
        latest: value.latest ?? null,
        updateAvailable: value.hasUpdate === true,
        changelog: typeof value.changelog === 'string' ? value.changelog.slice(0, MAX_CHANGELOG) : null,
        localChanges: { modified: files(value.localChanges?.modified), added: files(value.localChanges?.added) },
      });
      return true;
    }

    if (matched.route === 'uninstall-preview') {
      const preview = await uninstallPreview(name);
      if (!preview) { fail(res, 502, 'uninstall_preview_failed'); return true; }
      sendJson(res, 200, preview);
      return true;
    }

    let body;
    try { body = await readJsonBody(req, 4096); }
    catch (error) { sendJson(res, error.status || 400, { error: error.message }); return true; }
    if (!body || typeof body !== 'object' || Array.isArray(body)) { sendJson(res, 400, { error: 'invalid_request' }); return true; }

    let content;
    let label;
    try {
      if (matched.route === 'upgrade') {
        content = upgradeInstruction(registry, name, { currentVersion: record?.version, targetVersion: body.targetVersion });
        label = 'Component upgrade';
      } else {
        if (body.purge !== undefined && typeof body.purge !== 'boolean') { sendJson(res, 400, { error: 'invalid_request' }); return true; }
        if (body.confirmName !== undefined && body.confirmName !== null && typeof body.confirmName !== 'string') {
          sendJson(res, 400, { error: 'invalid_request' }); return true;
        }
        if (body.purge === true && body.confirmName !== name) {
          sendJson(res, 400, { error: 'confirm_name_mismatch', message: 'Type the component name to confirm purging its data.' });
          return true;
        }
        const preview = await uninstallPreview(name);
        if (!preview) { fail(res, 502, 'uninstall_preview_failed'); return true; }
        if (!preview.canConfirm) {
          sendJson(res, 409, { error: 'component_has_dependents', message: 'Other components depend on this component.', dependents: preview.dependents });
          return true;
        }
        content = uninstallInstruction(registry, name, { purge: body.purge === true, confirmName: body.confirmName ?? null });
        label = 'Component uninstall';
      }
    } catch (error) {
      if (!(error instanceof InstructionInputError)) throw error;
      sendJson(res, 400, { error: error.code });
      return true;
    }
    const queued = await sendToOrigin(content, { rejected: 'C4 did not queue the instruction', logLabel: label });
    sendCommandJson(res, 200, queued);
    return true;
  };
}
