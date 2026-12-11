import { hostContext, hostGrantsLost } from './internal-channel.js';

// What the host component socket asks Core: who the caller is and what it may read (sandbox/host-component.js), and
// the checks the sandbox gateway makes before it forwards a request (sandbox/dashboard-policy.js, c4-group-scope.js).
// Reusing Core's own functions keeps the two entries refusing the same requests.

/**
 * `resolve`, `admit` and `track` for createHostComponentHandler, and `revalidate(name)`, which closes the open
 * requests of a component that lost a grant they rely on. Dashboard calls it after it saves that component's profile.
 */
export function createHostComponentAccess({ zylosDir, loadCoreModule }) {
  const open = new Set();
  // Counts the saves of each component's profile. Grants read before a save may predate it: `stale()` says so.
  const saves = new Map();
  const saved = name => saves.get(name) ?? 0;
  const core = name => loadCoreModule('sandbox/' + name);

  async function resolve(value) {
    const before = saved(value);
    const { resolveHostComponent, hostComponentGrants } = await core('host-component.js');
    const identity = await resolveHostComponent(value, { root: zylosDir });
    if (!identity) return null;
    const { dashboardApi } = await hostComponentGrants(identity, { root: zylosDir });
    return { name: identity.name, dashboardApi, stale: () => saved(identity.name) !== before };
  }

  return {
    resolve,
    // `single` is the handler's one reading of the session mode for this request, so the pre-checks and the route
    // table never disagree about Origin's single-session metrics view.
    async admit(req, name, { single = false } = {}) {
      const [{ dashboardRequestDecision }, { componentOwnsGroup }] = await Promise.all([
        core('dashboard-policy.js'), core('c4-group-scope.js'),
      ]);
      const { grant, reasonCode, groups } = dashboardRequestDecision(req.method, req.url, name, { singleSession: () => single });
      if (!grant) return reasonCode;
      for (const group of groups ?? []) {
        if (!await componentOwnsGroup(name, group)) return 'CROSS_CHANNEL_FORBIDDEN';
      }
      return null;
    },
    track(entry) {
      open.add(entry);
      entry.res.once('close', () => open.delete(entry));
    },
    // Requests still being admitted are not open yet; the handler sees their grants as stale and reads them again.
    async revalidate(name) {
      const version = saved(name) + 1;
      saves.set(name, version);
      if (![...open].some(entry => entry.component === name)) return;
      let actions = new Set();
      // A component that no longer resolves (now sandboxed, uninstalled or its profile broken) keeps nothing open.
      try {
        const current = await resolve(name);
        if (current) actions = hostContext(current.name, current.dashboardApi).actions;
      } catch {}
      // A later save has its own revalidation, which reads newer grants than these, whether this read failed or not.
      if (saved(name) !== version) return;
      for (const entry of open) {
        if (entry.component === name && hostGrantsLost(entry, actions)) entry.res.destroy();
      }
    },
  };
}
