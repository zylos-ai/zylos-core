import fs from 'fs';
import { loadCoreModule } from './core-modules.js';
import { enqueueMachineControl } from './machine-control.js';
import { durableJson } from './runtime-generation.js';

const { runtimesWith } = await loadCoreModule('runtime/descriptors.js');
// Optional usage must not load the native DB/reader graph until a sample is requested.
const readAccountUsage = async (...args) => (await loadCoreModule('session-state-reader.js')).readAccountUsage(...args);

export class UsageMonitor {
  constructor(adapter, options = {}) {
    this.adapter = adapter;
    this.options = options;
    this.lastUsageCheckAt = 0;
  }

  get runtimeId() {
    return this.adapter.runtimeId;
  }

  initializeLastCheckAt(nowEpoch) {
    const usageState = this.loadUsageState();
    if (this.adapter.accountQuota.sampleOnStart) return 0;
    if (usageState?.lastCheckEpoch) return usageState.lastCheckEpoch;
    return nowEpoch;
  }

  isMonitorEnabled() {
    return this.options.monitorEnabled;
  }

  isAlertEnabled() {
    return this.options.alertEnabled;
  }

  getLastMonitorRunAt() {
    return this.lastUsageCheckAt;
  }

  getLastAlertRunAt() {
    const state = this.loadUsageAlertState();
    return state?.lastCheckedAt ? Math.floor(new Date(state.lastCheckedAt).getTime() / 1000) : 0;
  }

  canRunTask({ activeHoursOnly = false } = {}) {
    if (!runtimesWith('accountQuota').includes(this.runtimeId)) return false;
    if (!activeHoursOnly) return true;
    const hour = this.options.getLocalHour();
    return this.options.activeHoursStart <= hour && hour < this.options.activeHoursEnd;
  }

  async runMonitor({ currentTime }) {
    const limits = await (this.options.readAccountUsage ?? readAccountUsage)(this.runtimeId);
    const pools = limits?.pools?.map(pool => ({ id: pool.id, label: pool.label, usage: normalizeAccountUsage(pool) }));
    const snapshot = normalizeAccountUsage(limits);
    this.latestSample = snapshot;
    this.latestUsageState = null;
    const source = 'account_sampler';
    if (!snapshot && !pools?.some(pool => pool.usage)) {
      this.options.log(`Usage monitor (${this.runtimeId}): no eligible account sample`);
      this.lastUsageCheckAt = currentTime;
      return true;
    }

    const usage = {
      session: snapshot?.sessionPercent,
      sessionResets: snapshot?.sessionResets,
      weeklyAll: snapshot?.weeklyAllPercent,
      weeklyAllResets: snapshot?.weeklyAllResets,
      weeklySonnet: snapshot?.weeklySonnetPercent,
      weeklySonnetResets: snapshot?.weeklySonnetResets,
      fiveHour: snapshot?.fiveHourPercent,
      fiveHourResets: snapshot?.fiveHourResets
    };
    const now = new Date().toISOString();
    const tierMetric = usage.weeklyAll ?? usage.fiveHour;
    const tier = this.getUsageTier(tierMetric ?? 0);

    const usageData = {
      lastCheck: now,
      lastCheckEpoch: currentTime,
      session: { percent: usage.session, resets: usage.sessionResets },
      weeklyAll: { percent: usage.weeklyAll, resets: usage.weeklyAllResets },
      weeklySonnet: { percent: usage.weeklySonnet, resets: usage.weeklySonnetResets },
      fiveHour: { percent: usage.fiveHour, resets: usage.fiveHourResets },
      tier,
      statusShape: source,
      ...(pools ? { pools } : {}),
    };

    this.options.log(
      `Usage monitor (${this.runtimeId}): source=${source} session=${usage.session ?? 'null'}% ` +
      `5h=${usage.fiveHour ?? 'null'}% weekly=${usage.weeklyAll ?? 'null'}% tier=${tier}`
    );

    this.latestUsageState = usageData;
    this.writeUsageState(usageData);
    this.lastUsageCheckAt = currentTime;
    return true;
  }

  async runAlert({ currentTime }) {
    await this.runMonitor({ currentTime });
    const checkedAt = new Date(currentTime * 1000).toISOString();
    const alertState = this.loadUsageAlertState();
    const writeCheckedState = (patch = {}) => {
      this.writeUsageAlertState({
        version: 1,
        ...alertState,
        lastCheckedAt: checkedAt,
        sourceRuntime: this.runtimeId,
        ...patch
      });
    };

    const state = this.latestUsageState;
    if (!state) {
      this.options.log(`Usage alert (${this.runtimeId}): no usage state available`);
      writeCheckedState();
      return true;
    }

    if (state.pools) {
      const poolStates = { ...alertState?.pools };
      let allSent = true;
      for (const { id, label, usage } of state.pools) {
        if (!usage) continue;
        const tier = this.getUsageTier(Math.max(usage.weeklyAllPercent ?? 0, usage.fiveHourPercent ?? 0));
        const previous = poolStates[id] ?? {};
        const prevTime = Date.parse(previous.lastNotifiedAt) / 1000 || 0;
        if (tier !== 'ok' && (tierRank(tier) > tierRank(previous.lastNotifiedTier) ||
            currentTime - prevTime >= this.options.notifyCooldownSec)) {
          const windows = [
            ['5-hour', usage.fiveHourPercent, usage.fiveHourResets],
            ['Weekly', usage.weeklyAllPercent, usage.weeklyAllResets],
          ].filter(([, percent]) => percent != null);
          const message = [`Usage ${tier} (${label})`, ...windows.map(([name, percent, reset]) =>
            `${name}: ${Math.round(percent)}% used${reset ? ` (resets ${new Date(reset * 1000).toISOString()})` : ''}`)].join('\n');
          if (await this.sendNotification(message)) {
            poolStates[id] = { ...previous, lastNotifiedTier: tier, lastNotifiedAt: checkedAt, lastObservedTier: tier };
          } else {
            allSent = false;
          }
        } else {
          poolStates[id] = { ...previous, lastObservedTier: tier };
        }
      }
      writeCheckedState({ pools: poolStates, ...(!allSent ? { lastCheckedAt: alertState?.lastCheckedAt ?? null } : {}) });
      return allSent;
    }

    const weekly = state.weeklyAll?.percent;
    if (weekly === null || weekly === undefined) {
      this.options.log(`Usage alert (${this.runtimeId}): no weekly usage metric available`);
      writeCheckedState();
      return true;
    }

    const tier = state.tier || this.getUsageTier(weekly);
    if (tier === 'ok') {
      writeCheckedState({ lastObservedTier: tier });
      return true;
    }

    const prevTier = alertState?.lastNotifiedTier || state.lastNotifiedTier || null;
    const prevNotifiedIso = alertState?.lastNotifiedAt || state.lastNotifiedAt || null;
    const prevNotifiedAt = prevNotifiedIso ? Math.floor(new Date(prevNotifiedIso).getTime() / 1000) : 0;
    const tierEscalated = prevTier !== tier && tierRank(tier) > tierRank(prevTier);
    const cooldownExpired = (currentTime - prevNotifiedAt) >= this.options.notifyCooldownSec;

    if (!tierEscalated && !cooldownExpired) {
      this.options.log(`Usage alert (${this.runtimeId}): suppressing notification (cooldown active, tier=${tier})`);
      writeCheckedState({ lastObservedTier: tier });
      return true;
    }

    const usage = {
      session: state.session?.percent,
      weeklyAll: state.weeklyAll?.percent,
      weeklySonnet: state.weeklySonnet?.percent,
      weeklyAllResets: state.weeklyAll?.resets
    };
    this.options.log(`Usage alert (${this.runtimeId}): notifying owner for tier=${tier}`);
    if (!await this.sendNotification(formatUsageNotification(usage, tier))) return false;
    writeCheckedState({
      lastObservedTier: tier,
      lastNotifiedTier: tier,
      lastNotifiedAt: checkedAt,
    });
    return true;
  }

  loadUsageState() {
    try {
      const stateFile = this.getUsageStateFile();
      if (!fs.existsSync(stateFile)) return null;
      return JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    } catch { }
    return null;
  }

  writeUsageState(data) {
    try {
      durableJson(this.getUsageStateFile(), data);
    } catch (err) {
      this.options.log(`Usage monitor: failed to write state (${err.message})`);
    }
  }

  getUsageStateFile() {
    return this.options.usageStateFile;
  }

  loadUsageAlertState() {
    try {
      if (!fs.existsSync(this.options.usageAlertStateFile)) return null;
      return JSON.parse(fs.readFileSync(this.options.usageAlertStateFile, 'utf8'));
    } catch { }
    return null;
  }

  writeUsageAlertState(data) {
    try {
      durableJson(this.options.usageAlertStateFile, data);
    } catch (err) {
      this.options.log(`Usage alert: failed to write state (${err.message})`);
    }
  }

  getUsageTier(weeklyPercent) {
    if (weeklyPercent >= this.options.criticalThreshold) return 'critical';
    if (weeklyPercent >= this.options.highThreshold) return 'high';
    if (weeklyPercent >= this.options.warnThreshold) return 'warning';
    return 'ok';
  }

  async sendNotification(message) {
    const content = `Usage alert received from activity monitor. Please forward this to the owner via their preferred DM channel:\n\n${message}`;
    const result = await (this.options.enqueueMachineControl ?? enqueueMachineControl)([
      'enqueue',
      '--content', content,
      '--priority', '1',
      '--available-in', '5',
      '--no-ack-suffix'
    ], {readMode:this.options.readMode, run:this.options.runC4Control});
    if (result.ok) {
      this.options.log(`Usage monitor: notification enqueued (${result.output})`);
      return true;
    } else {
      this.options.log(`Usage monitor: notification enqueue failed (${result.output})`);
      return false;
    }
  }
}

function formatUsageNotification(usage, tier) {
  const weekly = usage.weeklyAll ?? 0;
  const session = usage.session ?? 0;
  const resets = usage.weeklyAllResets || 'unknown';

  const tierLabels = {
    warning: '⚠️ Usage Warning',
    high: '🔶 Usage High',
    critical: '🔴 Usage Critical'
  };

  const lines = [
    tierLabels[tier] || 'Usage Alert',
    '',
    `Weekly (all models): ${weekly}% used`,
    `Session: ${session}% used`
  ];

  if (usage.weeklySonnet !== undefined && usage.weeklySonnet !== null) {
    lines.push(`Weekly (Sonnet): ${usage.weeklySonnet}% used`);
  }

  lines.push(`Resets: ${resets}`);

  if (tier === 'critical') {
    lines.push('', 'Approaching plan limit. Consider reducing activity to avoid interruption.');
  } else if (tier === 'high') {
    lines.push('', 'Usage is elevated. Monitor closely.');
  }

  return lines.join('\n');
}

function tierRank(tier) {
  const ranks = { ok: 0, warning: 1, high: 2, critical: 3 };
  return ranks[tier] ?? 0;
}

/** The account reader has already selected one matching live source. */
export function normalizeAccountUsage(limits) {
  if (!limits || typeof limits !== 'object') return null;
  const five = limits.fiveHour ?? limits.five_hour ?? limits.primary;
  const weekly = limits.sevenDay ?? limits.seven_day ?? limits.secondary;
  const sonnet = limits.seven_day_sonnet ?? limits.sonnet;
  const percent = value => { const n=value?.usedPercentage ?? value?.used_percentage ?? value?.used_percent; return Number.isFinite(n) ? n : null; };
  const reset = value => value?.resetsAt ?? value?.resets_at ?? null;
  if ([five,weekly,sonnet].every(value => percent(value) === null)) return null;
  return {sessionPercent:null,sessionResets:null,fiveHourPercent:percent(five),fiveHourResets:reset(five),
    weeklyAllPercent:percent(weekly),weeklyAllResets:reset(weekly),weeklySonnetPercent:percent(sonnet),weeklySonnetResets:reset(sonnet)};
}
