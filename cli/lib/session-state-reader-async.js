import { findRuntime, getRuntime } from './runtime/index.js';
import { runtimesWith } from './runtime/descriptors.js';
import path from 'node:path';
import { BUILTIN_CREDENTIAL, credentialOf, liveCredential } from './runtime-credential.js';
import { openReadStore } from './c4-read-store.js';
import { zylosRoot } from './session-group-paths.js';
import { groupRunDir, tmuxNameForGroup } from './session-group-paths.js';
import { openTmuxConnection } from './runtime/tmux-connection.js';
import { isIdentityError, tmuxError } from './runtime/tmux-protocol.js';
import { observeSessionTarget, readProcessTree as defaultReadProcessTree, resetProcessTreeConfirmation } from './runtime/session-target.js';
import { observeSessionTargets } from './runtime/session-batch-observation.js';
import { readJsonSample, sampleResult, sameIdentity } from './session-usage-reader.js';
import { projectCredentialQuotas, readLiveAccountUsageByCredential, readRecordedAccountUsage,
  readRecordedAccountUsageByCredential } from './recorded-account-usage.js';
import { readCredentialVersions } from './credentials/store.js';

const publicIdentity = value => Object.fromEntries(['present','tmuxName','runId','createdAt','runtime','launchConfig','ready','sessionId'].map(key => [key, value[key]]));
const absent = group => ({ present: false, tmuxName: tmuxNameForGroup(group ?? 'origin'), runId: null, createdAt: null,
  runtime: 'unknown', launchConfig: null, ready: false, sessionId: null });

/** Each read owns a bounded executor; repeated samples keep its pinned identity.
 * Internal dependency injection is for isolated tests; production uses real providers. */
export function createSessionReader({ open = openTmuxConnection, observe = observeSessionTarget, env = process.env,
  now = Date.now, connectionOptions = {}, resolveConfig,
  observeAll = observeSessionTargets, readReady, readProcessTree } = {}) {
  const batchReady = (group, cache) => {
    if (readReady) return readReady(group);
    const sample = readJsonSample(path.join(groupRunDir(group ?? 'origin', env), 'current-session.json'), 'status', cache);
    return sample.error ? null : sample.value;
  };
  async function readSessionTargets(groups, options = {}) {
    const connection = await open(connectionOptions);
    try {
      const all = await observeAll({ connection, readReady:batchReady, readProcessTree, ...options });
      if (groups === undefined) return all;
      return new Map(groups.map(group => [group, all.get(group ?? 'origin') ?? absent(group)]));
    } finally { await connection.close(); }
  }
  async function readLiveIdentities(groups) {
    return new Map([...await readSessionTargets(groups)].map(([group, target]) => [group, publicIdentity(target)]));
  }
  // Optional caller sampling is awaited between the two shared observations;
  // observationError invalidates its result when the captured target changes.
  async function readSessionStates(groups = [], { freshnessMs, usageFreshnessMs = freshnessMs, includeAllLive = false,
    sampleTarget, fileCache } = {}) {
    if (!Number.isFinite(freshnessMs) || freshnessMs < 0) throw new TypeError('freshnessMs must be a nonnegative number');
    if (typeof usageFreshnessMs !== 'number' || Number.isNaN(usageFreshnessMs) || usageFreshnessMs < 0) {
      throw new TypeError('usageFreshnessMs must be a nonnegative number');
    }
    const connection = await open(connectionOptions);
    try {
      let processTree;
      const getTree = () => processTree ??= (readProcessTree ?? defaultReadProcessTree)();
      const read = () => observeAll({ connection, readReady: group => batchReady(group, fileCache),
        readProcessTree: fileCache ? getTree : readProcessTree });
      const first = await read();
      const wanted = new Set([...groups, ...(includeAllLive ? first.keys() : [])]);
      const samples = new Map(await Promise.all([...wanted].map(async group => {
        const target = first.get(group ?? 'origin') ?? absent(group);
        const dir = groupRunDir(group ?? 'origin', env);
        const status = readJsonSample(path.join(dir, 'agent-status.json'), 'status', fileCache);
        const context = (await findRuntime(target.runtime))?.context;
        const usage = context?.readUsageSample({ dir, sessionGroup: group, identity: target, env, fileCache })
          ?? { error: 'missing', sampledAt: null };
        const usageFreshness = context?.usageSampleExpires === false ? Infinity : usageFreshnessMs;
        return [group, { target, status, usage, usageFreshness, sampled:await sampleTarget?.(group, target) }];
      })));
      let last;
      try {
        if (processTree) await Promise.resolve(processTree).then(resetProcessTreeConfirmation, () => {});
        last = await read();
      }
      catch (error) { if (!isIdentityError(error) && error.code !== 'TMUX_NO_SERVER') throw error; last = new Map(); }
      return new Map([...samples].map(([group, sample]) => {
        const { target, status, usage, usageFreshness } = sample;
        const final = last.get(group ?? 'origin') ?? absent(group);
        const stable = target.present && final.present && ['runId','serverGeneration','tmuxSessionId','paneId','runtime','createdAt','sessionId'].every(key => target[key] === final[key]);
        return [group, { identity:publicIdentity(target),
          target:stable ? target : { ...target, ready:false, runtime:'unknown', runtimeObservation:'unavailable', runtimePid:undefined },
          ...(sampleTarget ? { sampled:sample.sampled } : {}),
          ...(target.present && !stable ? { observationError:tmuxError('TARGET_GONE', 'Batch target changed during observation') } : {}),
          status:sampleResult(status, target, final, freshnessMs, now()),
          usage:sampleResult(usage, target, final, usageFreshness, now()) }];
      }));
    } finally { await connection.close(); }
  }
  async function withConnection(group, operation) {
    const connection = await open(connectionOptions);
    const read = () => observe({ sessionGroup: group, connection });
    try { return await operation(read); }
    finally { await connection.close(); }
  }
  async function readLiveIdentity(group) { return withConnection(group, async read => publicIdentity(await read())); }
  /** usageFreshnessMs bounds the usage sample's age separately (default: freshnessMs). The runtime writes that sample
   * only after the session's own requests, so an idle session's last one is still its current usage.
   * AGY statusLine is change-driven: its usage sample has no age limit. Live target
   * observations still bracket it, and run/session/version checks remain required. */
  async function readSessionState(group, { freshnessMs, usageFreshnessMs = freshnessMs } = {}) {
    if (!Number.isFinite(freshnessMs) || freshnessMs < 0) throw new TypeError('freshnessMs must be a nonnegative number');
    if (typeof usageFreshnessMs !== 'number' || Number.isNaN(usageFreshnessMs) || usageFreshnessMs < 0) {
      throw new TypeError('usageFreshnessMs must be a nonnegative number');
    }
    return withConnection(group, async read => {
      const first = await read();
      const dir = groupRunDir(group ?? 'origin', env);
      const status = readJsonSample(path.join(dir, 'agent-status.json'), 'status');
      const context = (await findRuntime(first.runtime))?.context;
      const usage = context?.readUsageSample({ dir, sessionGroup: group, identity: first, env })
        ?? { error: 'missing', sampledAt: null };
      const usageFreshness = context?.usageSampleExpires === false ? Infinity : usageFreshnessMs;
      let last;
      try { last = await read(); }
      catch (error) {
        if (!isIdentityError(error) && error.code !== 'TMUX_NO_SERVER') throw error;
        last = absent(group);
      }
      return { identity: publicIdentity(first), status: sampleResult(status, first, last, freshnessMs, now()),
        usage: sampleResult(usage, first, last, usageFreshness, now()) };
    });
  }
  async function resolveTargetLaunch(sessionGroup) {
    const live = await readLiveIdentity(sessionGroup);
    if (live.present) return { runtime: live.runtime, launchConfig: live.launchConfig };
    if (!resolveConfig && sessionGroup !== null) {
      const { store, close } = await openReadStore(zylosRoot(env));
      try {
        const launchConfig = store.resolveSessionLaunchConfig({ sessionGroup, sessionMode: 'multi' });
        return { runtime: launchConfig.runtime, launchConfig };
      }
      finally { close(); }
    }
    const resolve = resolveConfig || (await import('../../skills/comm-bridge/scripts/c4-db.js')).resolveSessionLaunchConfig;
    if (typeof resolve !== 'function') throw Object.assign(new Error('Session launch configuration resolver is unavailable'), { code: 'DEPENDENCY_UNAVAILABLE' });
    const launchConfig = await resolve({ sessionGroup, sessionMode: sessionGroup === null ? 'single' : 'multi' });
    return { runtime: launchConfig.runtime, launchConfig };
  }
  async function resolveTargetRuntime(sessionGroup) {
    return (await resolveTargetLaunch(sessionGroup)).runtime;
  }
  async function resolveHealthTarget(sessionGroup) {
    const { runtime, launchConfig } = await resolveTargetLaunch(sessionGroup);
    return { runtime, credential: credentialOf(launchConfig) };
  }
  async function readAccountSamples(runtime) {
    if (!runtimesWith('accountQuota').includes(runtime)) throw new TypeError('Unknown runtime');
    const { accountQuota } = (await getRuntime(runtime)).usage;
    const samples = [];
    const connection = await open(connectionOptions);
    try {
      const read = () => observeAll({ connection, readReady:batchReady, readProcessTree });
      const first = await read();
      const candidates = [];
      for (const [sessionGroup, identity] of first) {
        if (!identity.ready || identity.runtime !== runtime) continue;
        const credential = liveCredential(identity);
        if (credential === null) continue;
        const sample = accountQuota.readLiveSample({ sessionGroup, identity, env });
        if (sample) candidates.push({ sessionGroup, identity, sample: { ...sample, credential } });
      }
      if (!candidates.length) return samples;
      const last = await read();
      for (const { sessionGroup, identity, sample } of candidates) {
        if (!sameIdentity(identity, last.get(sessionGroup))) continue;
        samples.push(sample);
      }
    } finally { await connection.close(); }
    samples.sort((a, b) => b.mtime - a.mtime);
    return samples;
  }
  function quotaVersions(runtime) {
    return readCredentialVersions(runtime, { root: zylosRoot(env) });
  }
  async function readLiveAccountUsage(runtime) {
    const versions = quotaVersions(runtime);
    return readLiveAccountUsageByCredential(await readAccountSamples(runtime), versions);
  }
  async function readAccountUsage(runtime, { allowRecorded, credential = BUILTIN_CREDENTIAL } = {}) {
    if (!allowRecorded) return (await readLiveAccountUsage(runtime)).get(credential) ?? null;
    const versions = quotaVersions(runtime);
    const samples = await readAccountSamples(runtime);
    return readRecordedAccountUsage(runtime, env, now(), samples, { credential, versions });
  }
  /** Dashboard shares one identity-validated scan for both selection policies. */
  async function readAccountUsageSnapshot(runtime) {
    const versions = quotaVersions(runtime);
    const samples = await readAccountSamples(runtime);
    return { live: readLiveAccountUsageByCredential(samples, versions),
      recorded: await readRecordedAccountUsageByCredential(runtime, env, now(), samples, { versions }), versions };
  }
  async function readCredentialQuotas(runtime) {
    if (!runtimesWith('accountQuota').includes(runtime)) return new Map();
    const { recorded } = await readAccountUsageSnapshot(runtime);
    return projectCredentialQuotas(recorded, now());
  }
  return { readLiveIdentity, readSessionState, readLiveIdentities, readSessionTargets, readSessionStates,
    resolveTargetRuntime, resolveHealthTarget, readAccountUsage, readAccountUsageSnapshot,
    readCredentialQuotas, readLiveAccountUsage };
}
