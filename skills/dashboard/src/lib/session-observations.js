import { loadCoreModule as defaultLoadCoreModule } from './core-modules.js';

const { runtimesWith } = await defaultLoadCoreModule('runtime/descriptors.js');
const { createSessionFileCache } = await defaultLoadCoreModule('session-usage-reader.js');
const { liveCredential } = await defaultLoadCoreModule('runtime-credential.js');

export function createInstancePayloadReader({ refreshDashboardState, scheduleTz, buildInstancePayload }) {
  return async () => {
    await Promise.all([refreshDashboardState({ maxAgeMs: 5000 }), scheduleTz()]);
    return buildInstancePayload();
  };
}

/** One identity-validated batch shared by Origin, fleet and account projections.
 * This provider owns no timers: only an explicit observer can initiate tmux IO. */
export function createSessionObservations({ loadCoreModule = defaultLoadCoreModule,
  zylosDir = process.env.ZYLOS_DIR || process.cwd(), now = Date.now, ttlMs = 2000 } = {}) {
  let cache = null, pending = null;
  const fileCache = createSessionFileCache();
  const env = { ...process.env, ZYLOS_DIR: zylosDir };
  /** Current credential versions for cache validation; it reads only public metadata. */
  async function readCredentialVersions(runtime) {
    const { readCredentialVersions: read } = await loadCoreModule('credentials/store.js');
    return read(runtime, { root: zylosDir });
  }
  async function accountSnapshot(runtime) {
    if (!runtimesWith('accountQuota').includes(runtime)) throw new TypeError('Unknown runtime');
    const { readLiveAccountUsageByCredential, readRecordedAccountUsageByCredential } =
      await loadCoreModule('recorded-account-usage.js');
    // Versions are read before samples, so a replacement during this read invalidates the result.
    const versions = await readCredentialVersions(runtime);
    const samples = [...(cache?.observations.values() ?? [])]
      .filter(item => item.identity.present && item.identity.ready && item.identity.runtime === runtime &&
        !item.observationError && item.status.reason !== 'identity_changed' && item.sampled)
      .map(item => item.sampled).sort((a, b) => b.mtime - a.mtime);
    return { live: readLiveAccountUsageByCredential(samples, versions),
      recorded: await readRecordedAccountUsageByCredential(runtime, env, now(), samples, { versions }), versions };
  }
  // Stable function identities let the shared account cache retain its cadence.
  const reader = {
    readAccountUsageSnapshot: accountSnapshot,
    readCredentialVersions,
    async readAccountUsage(runtime, { allowRecorded = false, credential = 'builtin' } = {}) {
      const value = await accountSnapshot(runtime);
      return (allowRecorded ? value.recorded : value.live).get(credential) ?? null;
    },
    async readRuntimeHealth(runtime, credential) {
      return (await loadCoreModule('session-state-reader.js')).readRuntimeHealth(runtime, credential);
    },
  };
  async function build() {
    const [config, sessions, { getRuntime }] = await Promise.all([
      loadCoreModule('config.js'), loadCoreModule('session-state-reader.js'),
      defaultLoadCoreModule('runtime/index.js'),
    ]);
    const quotas = new Map(await Promise.all(runtimesWith('accountQuota').map(async id =>
      [id, (await getRuntime(id)).usage.accountQuota])));
    // mode stays the effective mode (no key = single) for existing readers; sessionMode is the raw value.
    const sessionMode = config.readSessionMode().mode;
    const mode = sessionMode ?? 'single';
    const group = mode === 'multi' ? 'origin' : null;
    // Native single runs only Origin, so its live session is read; an instance without the key
    // still runs its one null-group session. Single-mode readers keep it under the null key.
    const read = mode === 'single' && sessionMode !== null ? 'origin' : group;
    fileCache.advance();
    const observed = await sessions.readSessionStates([read], {
      freshnessMs: 5000, usageFreshnessMs: Infinity, includeAllLive: mode === 'multi', fileCache,
      sampleTarget(sessionGroup, identity) {
        if (!identity.present || !identity.ready) return null;
        // A live sample belongs to the credential its run was launched with; an unknown one is dropped.
        const credential = liveCredential(identity);
        if (credential === null) return null;
        const sample = quotas.get(identity.runtime)?.readLiveSample({ sessionGroup, identity, env, fileCache });
        return sample ? { ...sample, credential } : null;
      },
    });
    const observations = read === group ? observed : new Map([[group, observed.get(read)]]);
    const value = { mode, sessionMode, group, observations, reader, sampledAt: now() };
    cache = value;
    return value;
  }
  async function get({ fresh = false, maxAgeMs } = {}) {
    if (!fresh && maxAgeMs !== undefined && cache && now() - cache.sampledAt <= maxAgeMs) {
      // Observation bytes may be reused, but a session mode change invalidates
      // the set of sessions the sample represents.
      const { readSessionMode } = await loadCoreModule('config.js');
      if (cache) {
        try {
          if (readSessionMode().mode === cache.sessionMode) return cache;
        } catch { /* A refresh will report unreadable configuration. */ }
        cache = null;
      }
    }
    if (pending) {
      if (!fresh) return pending;
      await pending;
      return get({ fresh: true });
    }
    if (!fresh && cache && now() - cache.sampledAt < ttlMs) return cache;
    pending = build();
    try { return await pending; }
    catch (error) { cache = null; throw error; }
    finally { pending = null; }
  }
  async function resolveOfflineLaunch(sessionGroup) {
    const { openReadStore } = await loadCoreModule('c4-read-store.js');
    const { store, close } = await openReadStore(zylosDir);
    try { return store.resolveSessionLaunchConfig({ sessionGroup, sessionMode: sessionGroup === null ? 'single' : 'multi' }); }
    finally { close(); }
  }
  async function resolveOfflineHealthTarget(sessionGroup) {
    const { credentialOf } = await loadCoreModule('runtime-credential.js');
    const config = await resolveOfflineLaunch(sessionGroup);
    return { runtime: config.runtime, credential: credentialOf(config) };
  }
  /** Whether Origin is running, from the shared batch's Origin entry (the null
   * group in single, `origin` in multi); null when that cannot be established. */
  async function originPresence() {
    const { group, observations } = await get();
    const present = observations.get(group)?.identity?.present;
    return typeof present === 'boolean' ? present : null;
  }
  return { get, peek: () => cache, reader, resolveOfflineHealthTarget, originPresence, invalidate: () => { cache = null; } };
}
