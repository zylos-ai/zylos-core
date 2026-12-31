import fs from 'node:fs';
import path from 'node:path';
import { OPS_NOTICE_OFF, OWNER_NOTICE_SEND_UNKNOWN } from '../../../../comm-bridge/scripts/c4-owner-alert.js';

const MEMORY_WINDOW_MS = 5 * 60_000;
const ALERT_RETRY_MS = 5 * 60_000;
const RECOVERY_MS = 30 * 60_000;
// Allow timer drift and PM2 command latency, while breaking a window on a missed sample.
const SYSTEM_MAX_GAP_MS = 45_000;
const PM2_MAX_GAP_MS = 90_000;
const PM2_PREFIX = 'pm2:';
const PM2_DIAGNOSTICS = 'Use pm2 list to inspect status and pm2 logs <name> --lines 100 --nostream to read recent logs. Never run pm2 jlist, pm2 prettylist, pm2 describe, or pm2 env because they can expose process environment variables.';
const describe = value => Number.isFinite(value) ? String(value) : 'unavailable';

export function createHealthAlerts({ dataDir, readEnabled, sendAlert, sendToOrigin, now = () => performance.now(),
  log = message => console.error(message) }) {
  const file = path.join(dataDir, 'health-alerts.json');
  const reported = new Set();
  const episodes = new Map();
  let dirty = false;
  let lastSystem = null, lastPm2 = null, swapSince = null, pressureSince = null;
  try {
    const keys = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(keys)) throw new Error('expected a list of rule keys');
    for (const key of keys) {
      if (key === 'memory' || key === 'disk' || typeof key === 'string' && key.startsWith(PM2_PREFIX)) {
        reported.add(key);
        episodes.set(key, { normalSince: null });
      }
    }
  } catch (error) {
    if (error.code !== 'ENOENT') log(`[dashboard] Could not read health alerts: ${error.message}`);
  }

  function save() {
    if (!dirty) return;
    const temporary = `${file}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(temporary, JSON.stringify([...reported.keys()]) + '\n', { mode: 0o600 });
      fs.renameSync(temporary, file);
      dirty = false;
    } catch (error) {
      log(`[dashboard] Could not save health alerts: ${error.message}`);
    }
  }

  function markReported(key) {
    reported.add(key);
    dirty = true;
    save();
  }

  function forget(key) {
    episodes.delete(key);
    if (reported.delete(key)) dirty = true;
  }

  function updateRule(key, hit, details, at, continuous, diagnostics = '') {
    let episode = episodes.get(key);
    if (!episode) {
      if (!hit) return;
      episode = { normalSince: null, lastAttempt: -Infinity, queueOnly: false, pending: null };
      episodes.set(key, episode);
    }

    if (!continuous || hit !== false) episode.normalSince = null;
    if (hit === false) {
      episode.normalSince ??= at;
      if (at - episode.normalSince >= RECOVERY_MS) forget(key);
      return;
    }
    if (!hit || reported.has(key) || episode.pending || at - episode.lastAttempt < ALERT_RETRY_MS) return;

    episode.lastAttempt = at;
    const content = `Dashboard system health alert. ${details}`;
    episode.pending = Promise.resolve().then(async () => {
      if (!episode.queueOnly) {
        let delivery = false;
        try {
          delivery = await sendAlert(content, { audience: 'ops', reportUnknown: true });
        } catch (error) {
          delivery = error?.code === OWNER_NOTICE_SEND_UNKNOWN;
        }
        if (episodes.get(key) !== episode) return;
        episode.queueOnly = delivery === OPS_NOTICE_OFF;
        if (delivery === true) markReported(key);
        else if (!episode.queueOnly) log('[dashboard] Could not send system health alert.');
      }

      if (episode.queueOnly && episode.queueAccepted) {
        markReported(key);
        return;
      }
      if (!episode.queueOnly && episode.queueAccepted !== undefined) return;
      const prompt = `${content}${diagnostics} Investigate the cause and fix it if you can. ` +
        (episode.queueOnly ? 'Operational alerts are disabled. ' :
          'Core handles the initial alert. Report only new findings with zylos alert --audience ops. ') +
        'If a feature the owner is using is affected, use zylos alert --audience user and explain the impact in plain language.';
      episode.queueAccepted = false;
      try {
        const result = await sendToOrigin(prompt, {
          rejected: 'Could not queue the system health alert.',
          logLabel: 'system health alert',
        });
        // An unknown result may already have committed to C4.
        episode.queueAccepted = Boolean(result.ok || result.unknown);
        if (!episode.queueAccepted) log('[dashboard] Could not queue the system health alert.');
        else if (episode.queueOnly && episodes.get(key) === episode) markReported(key);
      } catch {
        log('[dashboard] Could not queue the system health alert.');
      }
    }).finally(() => {
      episode.pending = null;
    });
  }

  function waitForAlerts() {
    return Promise.all([...episodes.values()].map(episode => episode.pending));
  }

  function observeSystem(sample) {
    const at = now();
    const enabled = readEnabled();
    const continuous = lastSystem !== null && at - lastSystem <= SYSTEM_MAX_GAP_MS;
    const windowStart = (since, hit, startedAt) => enabled && hit ? (continuous ? since ?? startedAt : startedAt) : null;
    const sustained = since => since !== null && at - since >= MEMORY_WINDOW_MS;
    const pagingKnown = Number.isFinite(sample.swap_in_pages) && Number.isFinite(sample.swap_out_pages);
    const swapping = pagingKnown && (sample.swap_in_pages > 0 || sample.swap_out_pages > 0);
    // Each positive delta describes the interval since the preceding sample.
    swapSince = windowStart(swapSince, continuous && swapping, lastSystem);
    const level = sample.memory_pressure_level;
    // The macOS pressure level is instantaneous, so its window starts at the first high sample.
    pressureSince = windowStart(pressureSince, level >= 2, at);
    lastSystem = enabled ? at : null;
    const available = sample.mem_total_bytes > 0 && Number.isFinite(sample.mem_used_bytes)
      ? (sample.mem_total_bytes - sample.mem_used_bytes) / sample.mem_total_bytes * 100 : null;
    const pressure = sample.memory_psi_avg300;
    const lowMemory = available !== null && available < 10;
    const memoryHit = pressure >= 10 || lowMemory && sustained(swapSince) || sustained(pressureSince);
    const memoryKnown = memoryHit || available !== null && (!lowMemory || pagingKnown);
    const memoryDetails = `Memory pressure: available memory ${describe(available)}%, swap in ${describe(sample.swap_in_pages)} and out ${describe(sample.swap_out_pages)} pages in the last sample interval, PSI some avg300 ${describe(pressure)}%.`
      + (Number.isFinite(level) ? ` macOS memory pressure level ${level}.` : '');
    const disk = sample.disk_used_pct;
    updateRule('memory', enabled && memoryKnown ? memoryHit : null, memoryDetails, at, continuous);
    updateRule('disk', enabled && Number.isFinite(disk) ? disk > 90 : null, `Disk usage: ${describe(disk)}% on the filesystem containing the Zylos directory.`, at, continuous);
    save();
    return waitForAlerts();
  }

  function observePm2({ processes }) {
    const at = now();
    const enabled = readEnabled();
    const continuous = lastPm2 !== null && at - lastPm2 <= PM2_MAX_GAP_MS;
    lastPm2 = enabled ? at : null;
    const services = new Map();
    for (const { name, pm2_env: env } of processes) {
      if (typeof name !== 'string' || !name) continue;
      const key = PM2_PREFIX + name;
      // PM2 cluster workers can share a name. One errored worker is enough to alert for that service.
      const previous = services.get(key);
      if (!previous?.status || previous.status !== 'errored' && env?.status === 'errored') services.set(key, env);
    }
    for (const key of episodes.keys()) {
      if (key.startsWith(PM2_PREFIX) && !services.has(key)) forget(key);
    }
    for (const [key, service] of services) {
      const status = service?.status;
      const hit = enabled && status === 'errored' ? true : enabled && ['online', 'stopped'].includes(status) ? false : null;
      const label = key.slice(PM2_PREFIX.length).replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, '?').slice(0, 100);
      const name = JSON.stringify(label);
      updateRule(key, hit, `PM2 service ${name} is errored (restart count: ${describe(service?.restart_time)}).`, at, continuous, ` ${PM2_DIAGNOSTICS}`);
    }
    save();
    return waitForAlerts();
  }

  return { observeSystem, observePm2 };
}
