/** Account scans enumerate all live sessions. Share their bounded cadence across
 * Dashboard readers while keeping live-only and recorded selection independent.
 * One scan per engine serves every credential of that engine. */
export class AccountUsageCache {
  constructor({ ttlMs = 30000, now = Date.now } = {}) {
    this.ttlMs = ttlMs;
    this.now = now;
    this.readers = new WeakMap();
  }

  async read(runtime, { allowRecorded = false, credential = 'builtin' } = {}, reader) {
    const read = reader.readAccountUsageSnapshot;
    let entries = this.readers.get(read);
    if (!entries) this.readers.set(read, entries = new Map());
    const key = runtime;
    let entry = entries.get(key);
    // A replaced credential keeps its id, so a settled entry computed under another
    // version of any credential is stale even within its TTL.
    if (entry && !entry.pending && this.now() - entry.sampledAt < this.ttlMs) {
      const current = await reader.readCredentialVersions(runtime);
      if (entries.get(key) === entry && !sameVersions(entry.versions, current)) entries.delete(key);
    }
    entry = entries.get(key);
    const now = this.now();
    if (!entry || (!entry.pending && now - entry.sampledAt >= this.ttlMs)) {
      const created = entry = { sampledAt: now, pending: true };
      created.result = Promise.resolve().then(() => read(runtime))
        .then(value => { created.versions = value.versions; return value; })
        .catch(error => {
          // A transient failure must not suppress the next polling attempt.
          if (entries.get(key) === created) entries.delete(key);
          throw error;
        })
        .finally(() => { created.pending = false; });
      entries.set(key, created);
    }
    const value = await entry.result;
    return (allowRecorded ? value.recorded : value.live).get(credential) ?? null;
  }
}

/** Credential versions match when the same ids carry the same revisions. */
export function sameVersions(a, b) {
  if (!a || !b || a.size !== b.size) return false;
  for (const [id, { rev }] of a) if (b.get(id)?.rev !== rev) return false;
  return true;
}

export const accountUsageCache = new AccountUsageCache();
