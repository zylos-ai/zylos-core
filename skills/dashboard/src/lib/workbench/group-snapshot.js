import { readThresholdPolicy, sessionThreshold } from '../session-threshold.js';
import { runningObservationFromTarget } from '../../../../comm-bridge/scripts/c4-runtime-observer.js';
import { loadCoreModule as defaultLoadCoreModule } from '../core-modules.js';
import { Sanitizer } from '../sanitizer.js';
import { isDeepStrictEqual } from 'node:util';
import { createSessionObservations } from '../session-observations.js';
import { createCoreReads } from './core-reads.js';
import { describeSessionModel } from '../runtime/index.js';
import { mergeGroups, previewTaskIds, safePreview, safeRaw } from './group-merge.js';
import { readTaskNames as defaultReadTaskNames } from './schedule-read.js';
import { waitingReason } from './waiting-reason.js';
import { BUILTIN_CREDENTIAL, credentialNames, resolvedCredential, sessionHealthTarget, healthKey, healthRecord } from './session-credential.js';
import { classify, durationOf, sortRows, countRows } from './group-state.js';
import { createChannelRestartCounter, installedChannels } from './attention.js';
import { activityBuckets } from './activity-buckets.js';
import { workingHistory, END_TYPES, TOOL_TYPES, CHILD_TYPES } from './working.js';
import { queryAllEvents, readSnapshotEvents, activityLookbackLimit } from './snapshot-events.js';
const { resolveSessionHotTtl } = await defaultLoadCoreModule('session-hot-ttl.js');
const { rotationThresholdWarning } = await defaultLoadCoreModule('model-rotation-thresholds.js');
import { readPool, poolPositions } from './pool-capacity.js';
import { sameVersions } from '../account-usage-cache.js';
import path from 'node:path';
const { readConfigStrict } = await defaultLoadCoreModule('config-store.js');

/** The instance's default credential per engine; a missing file means none are configured. */
function readInstanceDefaultCredentials(zylosDir) {
  const result = readConfigStrict(path.join(zylosDir, '.zylos', 'config.json'));
  if (result.state === 'missing') return {};
  if (result.state === 'error') throw result.error;
  return result.config.default_credentials ?? {};
}

const { readPaneProcess } = await defaultLoadCoreModule('runtime/pane-process.js');
const { groupRunDir } = await defaultLoadCoreModule('session-group-paths.js');

const { runtimesWith, SUPPORTED_RUNTIMES } = await defaultLoadCoreModule('runtime/descriptors.js');
const { resolveCredentialId } = await defaultLoadCoreModule('credentials/resolve.js');
const { loadRuntimeContexts } = await defaultLoadCoreModule('model-rotation-thresholds.js');
const observationContexts = await loadRuntimeContexts();

function visibleObservations(batch, contexts, sanitizer) {
  if (!batch) return null;
  return new Map([...batch.observations].map(([group, { identity, status, usage, target, observationError }]) => {
    const context = Object.hasOwn(contexts, identity.runtime) ? contexts[identity.runtime] : null;
    const value = status.valid ? status.value : status.lastValue;
    const tools = status.valid && Array.isArray(value?.active_tool_details) ? value.active_tool_details.map(tool => ({
      id: tool.id, name: tool.name, detail: sanitizer.sanitizeToolDetail(tool.name, tool.input), startedAt: tool.startedAt,
    })) : [];
    return [group, {
      identity,
      status: { valid: status.valid, reason: status.reason, state: value?.state, tools,
        ...(status.reason === 'stale' ? { sampledAt: status.sampledAt } : {}) },
      usage: { valid: usage?.valid,
        facts: usage?.valid ? context?.usageFacts(usage.value) : null,
        compaction: usage?.valid && typeof context?.compactionTriggerTokens === 'function'
          ? context.compactionTriggerTokens(usage.value) : null },
      target: target?.present ? { present: true, ready: target.ready, runId: target.runId, runtime: target.runtime,
        launchConfig: target.launchConfig, group: target.rawF2?.ZYLOS_SESSION_GROUP,
        hasGroup: Object.hasOwn(target.rawF2 ?? {}, 'ZYLOS_SESSION_GROUP') } : null,
      observationError: observationError?.code,
    }];
  }));
}

const emptyNames = { listAll: () => new Map(), search: () => [] };
const activationTypes = ['activate_new', 'start_always', 'activate_failed', 'activate_timeout'];
function singleQueue(groups) {
  const queue = { pending: { count: 0, oldestAt: null, head: null }, running: { count: 0 },
    fence: null };
  for (const group of groups) {
    const pending = group.pending;
    queue.pending.count += pending.count;
    queue.running.count += group.running.count;
    if (pending.oldestAt !== null && (queue.pending.oldestAt === null || pending.oldestAt < queue.pending.oldestAt)) queue.pending.oldestAt = pending.oldestAt;
    const head = pending.head;
    if (head && (!queue.pending.head || head.priority < queue.pending.head.priority ||
      (head.priority === queue.pending.head.priority && head.id < queue.pending.head.id))) queue.pending.head = head;
  }
  return queue;
}


const finiteOrNull = value => typeof value === 'number' && Number.isFinite(value) ? value : null;
/** The host's latest CPU, memory and disk sample with its collection time; the page judges its age against readAt. */
export function systemSample(sample) {
  if (!sample || typeof sample !== 'object' || !Number.isFinite(sample.collectedAt)) return null;
  return { sampledAt: sample.collectedAt, cpuPct: finiteOrNull(sample.cpu_pct), cpuCount: finiteOrNull(sample.cpu_count),
    memUsedBytes: finiteOrNull(sample.mem_used_bytes), memTotalBytes: finiteOrNull(sample.mem_total_bytes),
    diskUsedPct: finiteOrNull(sample.disk_used_pct), diskFreeBytes: finiteOrNull(sample.disk_free_bytes) };
}

/** No timers: collection happens only in response to a read request. */
export function createGroupSnapshot({ zylosDir, store, c4Reader, loadCoreModule = defaultLoadCoreModule,
  now = Date.now, core = createCoreReads({ zylosDir, loadCoreModule, now }), sanitizer = new Sanitizer(zylosDir),
  displayNames = emptyNames, readConfigRuntime = () => null, channelRestartCounter = createChannelRestartCounter(),
  readChannels = () => installedChannels(zylosDir, loadCoreModule),
  readPm2 = () => null, readSystem = () => null, readTaskNames = ids => defaultReadTaskNames(zylosDir, ids),
  readDefaultCredentials = () => readInstanceDefaultCredentials(zylosDir),
  sessionObservations = createSessionObservations({ zylosDir, loadCoreModule, now }),
  readCredentialMeta = async () => {
    const { readCredentialMeta: read } = await loadCoreModule('credentials/store.js');
    return id => read(zylosDir, id);
  },
  readEvents = options => readSnapshotEvents(store, options) } = {}) {
  let cache = null, inflight = null, accountsCache = null;
  const activities = new Map();
  let launchDefaults = new Map();
  let hotTtlMs = 1800000;
  async function namesOfTasks(items) {
    const ids = previewTaskIds(items);
    if (!ids.length) return new Map();
    try { return await readTaskNames(ids); } catch { return new Map(); }
  }
  async function getSnapshot(at = now(), { fresh = false, cachedObservations = false, reuseBatch = false } = {}) {
    if (inflight) {
      if (!fresh) return inflight;
      // A lifecycle-triggered reader needs observations made after the pending
      // read, rather than reusing an old generation's in-flight snapshot.
      await inflight;
      return getSnapshot(at, { fresh, cachedObservations, reuseBatch });
    }
    const batch = cachedObservations ? sessionObservations.peek() : null;
    if (!fresh && reuseBatch && batch && cache?.batch === batch) return cache.value;
    const projection = batch ? visibleObservations(batch, observationContexts, sanitizer) : null;
    // Reuse the projection within its TTL when the sampled evidence used by the board is unchanged.
    const sameObservations = !cachedObservations || (batch && cache?.batch &&
      batch.mode === cache.batch.mode && batch.sessionMode === cache.batch.sessionMode && isDeepStrictEqual(projection, cache.projection));
    // Sampling runs every 2.5 s. Give unchanged samples one opportunity to
    // reuse a projection, while periodically refreshing queues and history.
    const ttl = cachedObservations ? 3000 : 2000;
    if (!fresh && cache && at - cache.builtAt < ttl && sameObservations) return cache.value;
    const build = reads => buildGroupSnapshot(at, { fresh, cachedObservations, batch, reads });
    inflight = core.withConnection ? core.withConnection(build) : build(core);
    try {
      const value = await inflight;
      const currentBatch = cachedObservations ? batch : sessionObservations.peek?.() ?? null;
      cache = { value, builtAt: now(), batch: currentBatch,
        projection: cachedObservations ? projection : visibleObservations(currentBatch, observationContexts, sanitizer) };
      return value;
    } finally { inflight = null; }
  }
  async function buildGroupSnapshot(at, { fresh = false, cachedObservations = false, batch: capturedBatch = null, reads } = {}) {
    const captured = new Map(), sources = {}, rawGroups = new Map();
    let mode = 'unreadable', status = null, statusError = null, reader, configObservationError;
    try { mode = (await loadCoreModule('config.js')).readSessionMode().mode ?? 'single'; }
    catch { mode = 'unreadable'; }
    try {
      const batch = !cachedObservations ? await sessionObservations.get({ fresh }) : capturedBatch;
      reader = sessionObservations.reader;
      if (!batch) throw new Error('Sessions have not been observed');
      mode = batch.mode;
      const { collectStatus } = await loadCoreModule('status-view.js');
      // Status gets the raw mode (null without the key). In native single it reads Origin, which the
      // shared batch and the single-view row both keep under the null key.
      const sessionMode = batch.sessionMode === undefined ? batch.mode : batch.sessionMode;
      status = await collectStatus({ mode: () => ({ mode: sessionMode }),
        list: () => [...batch.observations].filter(([, item]) => item.identity.present)
          .map(([sessionGroup]) => ({ sessionGroup })),
        // Core passes each engine's default credential; without one the engine's health is its built-in login's.
        health: (runtime, credential) => reader.readRuntimeHealth(runtime, credential ?? BUILTIN_CREDENTIAL),
        session: async requested => {
          const group = sessionMode === 'single' && requested === 'origin' ? null : requested;
          const observation = batch.observations.get(group);
          if (!observation) throw new Error('Session missing from shared observation');
          captured.set(group, observation);
          return observation;
        } });
      sources.status = { ok: true, readAt: now() };
    } catch (error) {
      configObservationError = error;
      statusError = 'status_unreadable';
      sources.status = { ok: false, reason: statusError, readAt: now() };
    }
    let sessionModeStatus;
    try {
      const { readSessionModeStatus } = await loadCoreModule('session-mode-status.js');
      sessionModeStatus = await readSessionModeStatus({ zylosDir, readMode: () => ({ mode }),
        readPm2: () => readPm2()?.processes?.find(process => process.name === 'activity-monitor')?.pm2_env?.status ?? 'unobservable' });
      sessionModeStatus.sessionMode = ['single', 'multi'].includes(mode) ? mode : 'unreadable';
    } catch (error) {
      sessionModeStatus = { sessionMode: ['single', 'multi'].includes(mode) ? mode : 'unreadable',
        transition: null, globalGate: null, blocked: null, supervisor: 'unknown', lastCompleted: null, lastEvents: [],
        error: { code: error.code ?? 'READ_FAILED', message: 'Session mode status could not be read' } };
    }
    const [c4, q] = await Promise.all([reads.groups({ localizedPreviews: true }), reads.groupQueues()]);
    // Counts and the offline page include the complete catalog, including groups
    // older than the activity window. The public APIs select their own rows.
    if (c4.ok && Array.isArray(c4.data)) c4.data = { groups: c4.data, hasOlder: false };
    sources.c4 = source(c4); sources.q = source(q);
    const taskNames = c4.ok ? await namesOfTasks(c4.data.groups) : new Map();
    const names = await displayNames.listAll();
    const { rows, hasOlder } = mergeGroups({ status, c4, q, names, taskNames, statusError }, sanitizer);
    const listKnown = status != null && status.groupListError == null;
    const ov = await reads.readOverrides([...new Set([...rows.map(row => row.sessionGroup).filter(group => group !== null), 'origin'])]);
    sources.ov = source(ov);
    const runtimeOverrides = new Map((ov.ok ? ov.data.runtime : []).map(item => [item.sessionGroup, item.runtime]));
    const modelsByGroup = new Map();
    for (const item of ov.ok ? ov.data.model : []) {
      if (!modelsByGroup.has(item.sessionGroup)) modelsByGroup.set(item.sessionGroup, new Map());
      modelsByGroup.get(item.sessionGroup).set(item.runtime, item);
    }
    if (mode === 'multi') {
      const known = new Set(rows.map(row => row.sessionGroup ?? 'origin'));
      for (const sessionGroup of runtimeOverrides.keys()) if (!known.has(sessionGroup)) {
        rows.push({ sessionGroup, presence: listKnown ? 'not_running' : 'unknown', name: names.get(sessionGroup) ?? null,
          live: null, c4: null, preview: null, origin: false,
          reason: listKnown ? null : statusError ?? 'group_list_failed' });
      }
    }
    // The credential each group is expected to start with: Core's rule (group setting, then the engine's default, then
    // the built-in login) over the overrides read above. Null means unknown: the credential part of the overrides could
    // not be read, or the id names a saved credential that is gone (Core refuses to start with it).
    const credentialOverrides = ov.ok ? ov.data.credential : null;
    const credentialDefaults = ov.ok ? ov.data.defaultCredentials : null;
    const resolvedCredentials = new Map(), expectedCredentials = new Map();
    for (const row of rows) {
      const selectedRuntime = ov.ok ? runtimeOverrides.get(row.sessionGroup) ?? ov.data.baseline.runtime : null;
      resolvedCredentials.set(row.sessionGroup, selectedRuntime == null ? null : resolvedCredential({ overrides: credentialOverrides,
        defaults: credentialDefaults, runtime: selectedRuntime, group: row.sessionGroup ?? 'origin' }));
    }
    const launched = [...captured.values()].flatMap(observation => [observation?.identity?.launchConfig, observation?.target?.launchConfig]);
    const needsMeta = [...resolvedCredentials.values()].some(expected => expected != null && expected.id !== BUILTIN_CREDENTIAL) ||
      launched.some(config => config && typeof config === 'object' && Object.hasOwn(config, 'credential') && config.credential !== BUILTIN_CREDENTIAL);
    let metaReader = null;
    if (needsMeta) { try { metaReader = await readCredentialMeta(); } catch { metaReader = null; } }
    const credentialName = credentialNames(metaReader);
    const messageTimes = new Map();
    let messageOrderKnown = true;
    if (c4Reader?.getGroupSortMessages && c4.ok) {
      try {
        const messages = c4Reader.getGroupSortMessages();
        for (const row of rows) {
          const key = row.sessionGroup ?? 'origin';
          const timestamp = messages.get(key)?.timestamp;
          messageTimes.set(key, timestamp == null ? null
            : timestamp.includes('T') ? timestamp : timestamp.replace(' ', 'T') + 'Z');
        }
      } catch { messageOrderKnown = false; }
    }
    let baselineRuntime = null;
    if (ov.ok) baselineRuntime = ov.data.baseline.runtime;
    else { try { baselineRuntime = await readConfigRuntime() ?? null; } catch {} }
    const sample = store.latestEventByType('pool_sample')?.metadata;
    const { occupancy, ...pool } = await readPool({ mode, now: at, sample, c4Reader, loadCoreModule });
    const activations = queryAllEvents(store, { since: new Date(at - 30 * 60000).toISOString(), types: activationTypes });
    if (!reader) reader = sessionObservations.reader;
    // Cached per-credential records expire with their TTL or when any credential's version changes.
    let accountsStale = !accountsCache || at - accountsCache.at >= 30000;
    if (!accountsStale) {
      const current = await Promise.all(Object.entries(accountsCache.records).map(async ([runtime, record]) =>
        !record || sameVersions(record.versions, await reader.readCredentialVersions(runtime))));
      accountsStale = current.includes(false);
    }
    if (accountsStale) {
      const records = {}, accountSources = {};
      await Promise.all(runtimesWith('accountQuota').map(async runtime => {
        try {
          const { recorded, versions } = await reader.readAccountUsageSnapshot(runtime);
          records[runtime] = { recorded, versions };
          accountSources[runtime] = { ok: true, readAt: now() };
        } catch {
          records[runtime] = null;
          accountSources[runtime] = { ok: false, reason: 'account_usage_unreadable', readAt: now() };
        }
      }));
      accountsCache = { at: now(), records, sources: accountSources };
    }
    // Each snapshot projects the engine's current default credential, so a default change applies at once.
    let defaults = null;
    try { defaults = readDefaultCredentials(); } catch { /* Without the defaults no credential can be chosen. */ }
    const accounts = {};
    sources.accounts = {};
    for (const runtime of runtimesWith('accountQuota')) {
      const sample = defaults ? accountsCache.records[runtime]?.recorded.get(resolveCredentialId({ defaults, runtime }).id) : null;
      const weekly = sample?.value?.seven_day ?? sample?.value?.sevenDay;
      const pools = sample?.value?.pools;
      accounts[runtime] = weekly || pools ? { ...weekly, ...(pools ? { pools } : {}),
        recordedAt: sample.recordedAt, live: sample.live } : null;
      sources.accounts[runtime] = defaults ? accountsCache.sources[runtime]
        : { ok: false, reason: 'account_usage_unreadable', readAt: accountsCache.sources[runtime]?.readAt ?? now() };
    }
    const thresholdPolicy = await readThresholdPolicy(zylosDir);
    hotTtlMs = resolveSessionHotTtl(thresholdPolicy.config).seconds * 1000;
    const currentLaunchDefaults = new Map();
    for (const row of rows) {
      const observation = captured.get(row.sessionGroup);
      row.createdAt = observation?.identity.createdAt ?? null;
      row.launchConfig = row.presence === 'starting' ? null : observation?.identity.launchConfig ?? null;
      row.launchDefault = null;
      const identity = observation?.identity;
      if (row.presence === 'running' && row.launchConfig?.mode === 'default' && identity?.runId) {
        const key = row.sessionGroup ?? 'origin';
        const cached = launchDefaults.get(key);
        const record = cached?.runId === identity.runId && cached.runtime === identity.runtime
          ? cached : readPaneProcess(groupRunDir(key, { ZYLOS_DIR: zylosDir }));
        if (record?.runId === identity.runId && record.runtime === identity.runtime) {
          row.launchDefault = record.launchDefault ?? null;
          currentLaunchDefaults.set(key, record);
        }
      }
      row.tools = observation?.status.valid && Array.isArray(observation.status.value.active_tool_details) ? observation.status.value.active_tool_details.map(tool => ({
        id: tool.id, name: tool.name, detail: sanitizer.sanitizeToolDetail(tool.name, tool.input), startedAt: tool.startedAt,
      })) : [];
      const usage = row.presence === 'starting' ? null : observation?.usage;
      const usageRuntime = observation?.identity.runtime;
      const context = usage?.valid && Object.hasOwn(thresholdPolicy.contexts, usageRuntime)
        ? thresholdPolicy.contexts[usageRuntime] : null;
      const facts = usage?.valid ? context?.usageFacts(usage.value) ?? {} : null;
      row.runningVersion = facts?.version ?? null;
      row.contextPct = facts?.usedPercent ?? (facts?.contextWindow > 0 && Number.isFinite(facts.usedTokens)
        ? facts.usedTokens / facts.contextWindow * 100 : null);
      if (observation && !usage?.valid) row.contextReason = 'usage_unreadable';
      // In single mode every channel feeds the one null-key Origin session.
      const singleOrigin = status?.view === 'single' && row.sessionGroup === null;
      if (singleOrigin && c4.ok) {
        const latest = c4.data.groups.reduce((latest, item) => item.preview && (!latest ||
          item.preview.timestamp > latest.preview.timestamp) ? item : latest, null);
        row.preview = safePreview(latest, sanitizer, taskNames);
        rawGroups.set('origin', latest?.sessionGroup ?? null);
      }
      row.queue = q.ok ? (singleOrigin ? singleQueue(q.data.groups) : q.data.groups.find(item => item.sessionGroup === row.sessionGroup)) ??
        { pending: { count: 0, oldestAt: null, head: null }, running: { count: 0 }, fence: null } : { known: false, reason: q.reason };
      row.fence = row.queue.known === false ? null : row.queue.fence ?? q.data.globalFence;
      const selectedRuntime = ov.ok ? runtimeOverrides.get(row.sessionGroup) ?? ov.data.baseline.runtime : null;
      const selectedModel = ov.ok ? modelsByGroup.get(row.sessionGroup)?.get(selectedRuntime) : null;
      row.target = row.presence === 'starting' ? { runtime: null, model: null }
        : row.presence === 'running' ? { runtime: observation?.identity.runtime ?? row.live?.runtime ?? null, model: !row.launchConfig ? null : row.launchConfig.mode === 'override'
          ? { model: row.launchConfig.model, effort: row.launchConfig.effort } : 'default',
          ...(row.launchConfig ? {} : { reason: 'launch_config_unreadable' }) }
        : ov.ok ? { runtime: selectedRuntime, model: selectedModel ? { model: selectedModel.model, effort: selectedModel.effort } : 'default' }
          : { runtime: null, reason: 'override_list_failed' };
      if (status?.view === 'single') row.target.onlyMulti = true;
      row.model = facts ? (typeof facts.model === 'string' ? facts.model : null)
        : row.launchConfig?.mode === 'override' ? row.launchConfig.model ?? null : null;
      row.effort = facts ? facts.effort ?? null : row.launchConfig?.effort ?? null;
      row.modelObserved = Boolean(typeof facts?.model === 'string' && facts.model.trim());
      const resolved = resolvedCredentials.get(row.sessionGroup);
      const expected = resolved != null && credentialName.exists(selectedRuntime, resolved.id) ? resolved.id : null;
      expectedCredentials.set(row.sessionGroup, expected);
      const desiredCredential = { credential: expected, credentialSource: expected == null ? null : resolved.source,
        credentialName: expected == null ? null : credentialName.name(selectedRuntime, expected) };
      row.desired = status?.view === 'single' || !ov.ok ? null : selectedModel
        ? { runtime: selectedRuntime, mode: 'override', model: selectedModel.model, effort: selectedModel.effort, ...desiredCredential }
        : { runtime: selectedRuntime, mode: 'default', ...desiredCredential };
      const running = ['running', 'starting'].includes(row.presence);
      row.rotationThreshold = observation?.status?.reason === 'identity_changed' ? null : sessionThreshold(thresholdPolicy, { runtime: row.target.runtime,
        usage: usage?.valid ? usage.value : null, launchConfig: row.launchConfig,
        ...(running ? {} : { desiredModel: selectedModel?.model ?? thresholdPolicy.defaultModels[row.target.runtime] }) });
      if (typeof context?.compactionTriggerTokens === 'function') {
        row.rotationWarning = rotationThresholdWarning(row.rotationThreshold, facts?.contextWindow, context.compactionTriggerTokens(usage.value));
      }
    }
    launchDefaults = currentLaunchDefaults;
    // One health target per session (the credential it runs, starts or is expected to start with), read once per
    // (engine, credential); the waiting reason and the list flags both use it. Both stay internal evidence: the
    // public results carry the conclusion (wait, flags.blocked) with the credential it was read for.
    const healthTargets = new Map(), credentialHealth = {};
    if (!reader) reader = sessionObservations.reader;
    for (const row of rows) {
      const target = sessionHealthTarget(row, captured.get(row.sessionGroup), expectedCredentials.get(row.sessionGroup));
      if (target.runtime !== undefined) target.credentialName = credentialName.name(target.runtime, target.credential);
      healthTargets.set(row.sessionGroup, target);
      const key = target.runtime === undefined ? null : healthKey(target);
      if (key === null || Object.hasOwn(credentialHealth, key)) continue;
      let record;
      try { record = await reader.readRuntimeHealth(target.runtime, target.credential); } catch { record = null; }
      credentialHealth[key] = healthRecord(record);
    }
    const positions = poolPositions(rows, occupancy);
    const owners = new Set((occupancy ?? []).map(slot => slot.sessionGroup));
    const requests = [];
    for (const row of rows) {
      row.wait = waitingReason(row, { healthTarget: healthTargets.get(row.sessionGroup), credentialHealth, activations, now: at, pool,
        position: positions.get(row.sessionGroup), ownsSlot: owners.has(row.sessionGroup) });
      row.state = classify(row, { statusError, now: at });
      const runId = row.live?.runId;
      const working = row.presence === 'running' && !!runId && sources.status.ok === true;
      const duration = row.state.kind === 'busy' && !!runId;
      if (working || duration) requests.push({ sessionGroup: row.sessionGroup, runId, working, duration,
        includeLegacyOrigin: mode === 'single' && row.sessionGroup === null });
    }
    const { groups, restarts } = await readEvents({ at, requests });
    await Promise.all(rows.filter(row => row.presence === 'running' && row.launchConfig?.mode === 'override')
      .map(async row => {
        const { runtime, model } = row.launchConfig;
        if (!SUPPORTED_RUNTIMES.includes(runtime)) return;
        const custom = await describeSessionModel(runtime, model);
        if (custom) row.customModel = custom;
      }));
    for (const row of rows) {
      const evidence = groups.get(row.sessionGroup);
      row.working = evidence?.workingEvents
        ? workingHistory(evidence.workingEvents, at, { ttlMs: hotTtlMs, tools: row.tools.length }).working : null;
      row.noResponse = evidence?.nudgeSince == null ? null : { since: evidence.nudgeSince };
      row.duration = durationOf(row, { now: at, events: evidence?.durationEvents,
        includeLegacyOrigin: mode === 'single' && row.sessionGroup === null });
    }
    let pm2Data = null;
    try {
      const sample = readPm2();
      if (Array.isArray(sample?.processes) && sample.processes.every(process => process !== null && typeof process === 'object')) pm2Data = sample;
    } catch { /* an unreadable service sample stays unknown */ }
    const services = pm2Data ? { online: pm2Data.processes.filter(process => process.pm2_env?.status === 'online').length,
      total: pm2Data.processes.length } : null;
    let system = null;
    try { system = systemSample(readSystem()); } catch { /* an unreadable host sample stays unknown */ }
    const value = { readAt: at, mode, view: status?.view ?? null, rows, counts: countRows(rows), hasOlder,
      listKnown, baselineRuntime,
      instance: { runtimeHealth: status?.runtimeHealth ?? null, supervisorPaused: status?.supervisorPaused ?? null, accounts,
        pool, services, system, sessionModeStatus, autoRestarts: { count: restarts } },
      overrides: ov.ok ? ov.data : null, sources };
    // Projection evidence is shared with the object APIs, but is not an extra
    // public copy of the event catalog or slot owners.
    // Exact names establish membership even when single-mode lists show only Origin.
    const catalog = new Set((c4.ok ? c4.data.groups : []).map(item => item.sessionGroup));
    // The public starting row omits launchConfig. The captured target can
    // already have it, and can distinguish an unready run from a lost identity.
    function observeConfig({ sessionGroup, sessionMode }) {
      if (configObservationError) throw configObservationError;
      if (sessionMode !== status?.sessionMode) return undefined;
      const key = sessionMode === 'single' ? null : sessionGroup;
      const observation = captured.get(key);
      if (observation?.observationError) throw observation.observationError;
      const target = observation?.target;
      if (target?.present) {
        return runningObservationFromTarget(target, { sessionGroup, sessionMode }, SUPPORTED_RUNTIMES);
      }
      if (observation?.identity?.present === false || (!observation && listKnown && sessionGroup !== 'origin')) {
        return { hasProcess: false };
      }
      return undefined;
    }
    Object.defineProperty(value, 'groupEvidence', { value: { activations, positions, owners, rawGroups, catalog, messageTimes, messageOrderKnown, runtimeOverrides, modelsByGroup, observeConfig, healthTargets, credentialHealth } });
    if (services) {
      let channels = [];
      try { channels = await readChannels(); } catch { /* skill discovery unavailable */ }
      services.channels = channels.flatMap(({ channel, service }) => {
        const process = pm2Data.processes.find(process => process.name === service);
        if (!process) return [];
        const send = c4Reader?.getChannelSendState?.(channel);
        return [{ channel, service, status: process.pm2_env?.status ?? null,
          restarts10m: channelRestartCounter.get(service, at),
          lastSendFailed: send?.lastSendFailed ?? null, consecutiveFailures: send?.consecutiveFailures ?? null }];
      });
    }
    value.rows = sortRows(rows);
    return value;
  }
  async function activity(range, ids, at = now()) {
    if (!['60m', '6h'].includes(range)) throw Object.assign(new Error('Invalid range'), { code: 'invalid_range', statusCode: 400 });
    const requested = new Set(ids);
    const key = JSON.stringify([...requested].sort());
    const prior = activities.get(range);
    if (prior?.key === key && at - prior.at < 30000) return prior.value;
    const snapshot = await getSnapshot(at);
    const singleOrigin = snapshot.mode === 'single' && snapshot.view === 'single';
    const rows = snapshot.rows.filter(row => requested.has(row.sessionGroup ?? (singleOrigin ? 'origin' : null)))
      .map(row => row.sessionGroup === null ? { ...row, sessionGroup: 'origin' } : row);
    const keys = rows.map(row => row.sessionGroup);
    const width = range === '60m' ? 60000 : 300000, size = range === '60m' ? 60 : 72;
    const start = Math.floor(at / width) * width - (size - 1) * width;
    const events = keys.flatMap(sessionGroup => queryAllEvents(store, { sessionGroup, includeLegacyOrigin: singleOrigin,
      since: new Date(start).toISOString(), until: new Date(at).toISOString(), sourceTime: true }));
    const runs = new Map(keys.map(key => [key, new Set()]));
    for (const row of rows) if (row.live?.runId && runs.has(row.sessionGroup)) runs.get(row.sessionGroup).add(row.live.runId);
    for (const event of events) if (event.run_id != null) runs.get(singleOrigin ? event.session_group ?? 'origin' : event.session_group)?.add(event.run_id);
    for (const [sessionGroup, runIds] of runs) for (const runId of runIds) {
      const filter = { sessionGroup, includeLegacyOrigin: singleOrigin, runId, until: new Date(start - 1).toISOString(), sourceTime: true, order: 'desc' };
      // Seed by source time, not insertion order: late ingestion must not hide a newer transition.
      events.push(...store.queryEvents({ ...filter, types: ['user_prompt_submit'], agentScope: 'main', limit: 1 }));
      events.push(...store.queryEvents({ ...filter, types: END_TYPES, agentScope: 'main', limit: 1 }));
      events.push(...store.queryEvents({ ...filter, limit: 1 }));
      // Keep starts independent of tool volume, and seed each child's own latest
      // tool so noisy siblings cannot evict its freshness at the window edge.
      events.push(...store.queryEvents({ ...filter, types: TOOL_TYPES, agentScope: 'main', limit: activityLookbackLimit }));
      events.push(...store.queryEvents({ ...filter, types: CHILD_TYPES, agentScope: 'child', limit: activityLookbackLimit }));
      events.push(...store.queryEvents({ ...filter, types: TOOL_TYPES, agentScope: 'child', latestPerAgent: true, limit: activityLookbackLimit }));
    }
    let inbound = [], inboundError = false;
    // All channel groups feed the sole session; C4 retains their channel keys.
    try { if (keys.length) inbound = c4Reader.getInboundTimes({ since: start, ...(singleOrigin ? {} : { groups: keys }) }); }
    catch { inboundError = true; }
    const value = activityBuckets({ range, now: at, rows,
      events: singleOrigin ? events.map(event => ({ ...event, session_group: event.session_group ?? 'origin' })) : events,
      inbound: singleOrigin ? inbound.map(message => ({ ...message, session_group: 'origin' })) : inbound, ttlMs: hotTtlMs });
    if (inboundError) return { ...value, inboundError: 'inbound_unreadable' };
    // Keep one result per range so arbitrary ID combinations cannot grow the cache.
    activities.set(range, { at: now(), key, value });
    return value;
  }
  // One group's stored message start, read only when someone opens it in the technical view. Key search puts the
  // exact key first; a first row with another key means the group was not found.
  async function raw(key, snapshot) {
    // Keep source selection tied to the detail request's snapshot generation.
    const rawGroups = snapshot.groupEvidence?.rawGroups;
    if (rawGroups?.has(key)) key = rawGroups.get(key);
    if (key === null) return { raw: null };
    const result = await core.groups({ keyMatch: key, limit: 1, raw: true });
    if (!result.ok) throw Object.assign(new Error('Group read failed'), { statusCode: 502, code: 'group_raw_failed', reason: 'c4_groups_failed' });
    return { raw: safeRaw(result.data.find(item => item.sessionGroup === key)?.preview?.messageRaw, sanitizer) };
  }
  return { getSnapshot, getCachedSnapshot: () => cache?.value ?? null, hotTtlMs: () => hotTtlMs, activity, channelRestartCounter, raw };
}

function source({ ok, reason, detail, readAt }) { return { ok, ...(reason ? { reason } : {}), ...(detail ? { detail } : {}), readAt }; }
