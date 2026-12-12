import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { getDataDir } from './config.js';
import { SETTINGS_REQUEST_BODY_LIMIT } from '../../public/js/wb/dashboard-routes.js';
import { withConfigLock } from './config-mutation.js';
import { readJsonBody, sendJson } from './http.js';
import { loadCoreModule } from './core-modules.js';

const { readConfigStrict, updateConfigStore } = await loadCoreModule('config-store.js');
const { updateConfigWithLock } = await loadCoreModule('config-lock.js');
const { appendEvent, rotateEventLog } = await loadCoreModule('event-log.js');
const { normalizePublicUrl } = await loadCoreModule('public-address.js');

const lifetime = 24 * 60 * 60 * 1000;
export const validRequestId = id => typeof id === 'string' &&
  /^sr_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id);

function fail(status, code, requestId) {
  throw Object.assign(new Error(code), { status, code, requestId });
}

function read(file) {
  const result = readConfigStrict(file);
  if (result.state === 'error') fail(503, 'SETTINGS_REQUEST_STORE_UNAVAILABLE');
  return result.config ?? {};
}

function statusView(record) {
  const { requestId, key, value, status, createdAt, decidedAt, error } = record;
  return { requestId, key, value, status, createdAt, ...(decidedAt && { decidedAt }), ...(error && { error }) };
}

export function createSettingsRequests({ zylosDir, timezone, notify = async () => {}, now = Date.now,
  log = message => process.stderr.write(`[settings-request] ${message}\n`) }) {
  const dataDir = getDataDir(zylosDir);
  const stateFile = path.join(dataDir, 'settings-requests.json');
  const auditFile = path.join(dataDir, 'logs', 'settings-requests.jsonl');
  const configFile = path.join(zylosDir, '.zylos', 'config.json');
  const timestamp = () => new Date(now()).toISOString();

  function audit(event, record) {
    const { requestId, component, key, from, value, reason, error = null } = record;
    try {
      rotateEventLog(auditFile, { now: now() });
      appendEvent(auditFile, { ts: timestamp(), event, requestId, component, key, from, to: value, reason, error });
    } catch {
      log(`Audit write failed for ${requestId} (${event})`);
    }
  }

  // Every caller holds the request-store lock when changing request state.
  function save(record, event) {
    updateConfigStore(stateFile, { set: { [record.requestId]: record } });
    audit(event, record);
    return record;
  }

  function finish(record, status, error) {
    return save({ ...record, status, decidedAt: timestamp(), ...(error && { error }) }, status);
  }

  function reconcile(record) {
    if (record.status !== 'pending') return record;
    // An interrupted approval might already have changed a setting. Require a
    // fresh request instead of attempting the write or service restarts again.
    if (record.approvedAt) return finish(record, 'failed', 'APPROVAL_INTERRUPTED');
    if (Date.parse(record.expiresAt) <= now()) return finish(record, 'expired');
    return record;
  }

  function validatedValue(key, value) {
    if (key === 'public_url') {
      const normalized = normalizePublicUrl(value);
      if (!normalized) fail(400, 'INVALID_PUBLIC_URL');
      return normalized;
    }
    if (key !== 'tz') fail(400, 'INVALID_SETTING_KEY');
    try { timezone.validateRequest(value); }
    catch (error) {
      fail(400, error.code === 'TIMEZONE_NOT_ACCEPTED_BY_PLATFORM' ? error.code : 'INVALID_TIMEZONE');
    }
    return value;
  }

  async function request(component, body) {
    const { key, reason } = body ?? {};
    const value = validatedValue(key, body?.value);
    if (typeof reason !== 'string' || !reason.trim() || [...reason].length > 200 ||
        /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(reason)) fail(400, 'INVALID_REASON');

    const record = await withConfigLock(stateFile, () => {
      const from = key === 'tz' ? timezone.configuredTimezone() : read(configFile).public_url ?? null;
      const createdAt = timestamp();
      const entry = { requestId: `sr_${randomUUID()}`, component, key, from, value, reason, createdAt,
        expiresAt: new Date(Date.parse(createdAt) + lifetime).toISOString(), status: 'pending' };
      const unchanged = from === value || (key === 'public_url' && normalizePublicUrl(from) === value);
      const pending = Object.values(read(stateFile)).filter(item =>
        item.component === component && item.key === key && item.status === 'pending')
        .map(reconcile).find(item => item.status === 'pending');
      if (unchanged) { audit('unchanged', entry); return null; }
      if (pending) fail(409, 'REQUEST_PENDING', pending.requestId);
      return save(entry, 'requested');
    });
    if (!record) return { status: 200, body: { ok: true, status: 'unchanged' } };
    // Notification can take longer than the component's HTTP request.
    void Promise.resolve().then(() => notify(record)).catch(() => log(`Owner notice failed for ${record.requestId}`));
    return { status: 202, body: { ok: true, requestId: record.requestId, status: record.status, expiresAt: record.expiresAt } };
  }

  function get(component, id) {
    if (!validRequestId(id)) fail(404, 'REQUEST_NOT_FOUND');
    return withConfigLock(stateFile, () => {
      const record = read(stateFile)[id];
      if (!record || record.component !== component) fail(404, 'REQUEST_NOT_FOUND');
      return statusView(reconcile(record));
    });
  }

  function list() {
    return withConfigLock(stateFile, () => Object.values(read(stateFile)).filter(record => record.status === 'pending')
      .map(reconcile).filter(record => record.status === 'pending'));
  }

  async function apply(record) {
    const { key, from } = record;
    const value = validatedValue(key, record.value);
    if (key === 'public_url') {
      updateConfigWithLock({ configFile, lockFile: `${configFile}.lock`, update: { set: { public_url: value } },
        expected: { public_url: from } });
      return;
    }
    const saved = await timezone.save({ tz: value }, { expected: from });
    if (saved.restart_status !== 'known') return 'RESTART_INCOMPLETE';
    const services = saved.restart_services.map(({ name }) => name);
    if (!services.length) return;
    const restarted = await timezone.restart({ tz: value, confirm: true, services });
    if (!restarted.ok) return 'RESTART_INCOMPLETE';
  }

  function decide(id, decision) {
    if (!validRequestId(id)) fail(404, 'REQUEST_NOT_FOUND');
    if (!['approve', 'decline'].includes(decision)) fail(400, 'INVALID_DECISION');
    return withConfigLock(stateFile, async () => {
      const found = read(stateFile)[id];
      if (!found) fail(404, 'REQUEST_NOT_FOUND');
      const record = reconcile(found);
      if (found.status === 'pending' && record.error === 'APPROVAL_INTERRUPTED') return statusView(record);
      if (record.status !== 'pending') fail(409, 'REQUEST_ALREADY_DECIDED');
      if (decision === 'decline') return statusView(finish(record, 'declined'));
      const approved = save({ ...record, approvedAt: timestamp() }, 'approved');
      let warning;
      try { warning = await apply(approved); }
      catch (error) {
        const failure = ['CONFIG_VALUE_CHANGED', 'timezone_changed'].includes(error.code) ? 'SETTING_CHANGED'
          : error.status ? error.code : 'SETTING_WRITE_FAILED';
        return statusView(finish(approved, 'failed', failure));
      }
      return statusView(finish(approved, 'applied', warning));
    });
  }

  return { request, get, list, decide };
}

export function settingsRequestHandlers(requests) {
  const handle = run => async (reqContext) => {
    try {
      const { status, body } = await run(reqContext);
      sendJson(reqContext.res, status, body);
    } catch (error) {
      const status = error.name === 'ConfigMutationError' ? 503 : error.status ?? 500;
      const code = error.name === 'ConfigMutationError' ? 'SETTINGS_REQUEST_STORE_UNAVAILABLE' :
        error.status ? error.code ?? error.message : 'INTERNAL_ERROR';
      sendJson(reqContext.res, status, { ok: false, error: { code }, ...(error.requestId && { requestId: error.requestId }) });
    }
  };
  return {
    settingsRequestCreate: handle(async ({ req, context }) =>
      requests.request(context.component, await readJsonBody(req, SETTINGS_REQUEST_BODY_LIMIT))),
    settingsRequestStatus: handle(async ({ params, context }) =>
      ({ status: 200, body: await requests.get(context.component, params[0]) })),
  };
}
