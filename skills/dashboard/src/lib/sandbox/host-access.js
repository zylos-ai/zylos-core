import { hostContext, hostGrantsLost } from './internal-channel.js';
import fs from 'node:fs';
import path from 'node:path';
import { unrestrictedActions } from '../../../public/js/wb/dashboard-routes.js';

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
    const read = () => hostComponentGrants(resolveHostComponent(value, { root: zylosDir }), { root: zylosDir }).dashboardApi;
    return { name: identity.name, dashboardApi, read, stale: () => saved(identity.name) !== before };
  }

  function track(entry) {
    open.add(entry);
    const file = path.join(zylosDir, 'sandbox/profiles/components', entry.component + '.json');
    const changed = (current, previous) => {
      if (current.nlink || previous.nlink) void revalidate(entry.component);
    };
    fs.watchFile(file, { persistent: false, interval: 150 }, changed);
    entry.res.once('close', () => {
      open.delete(entry);
      fs.unwatchFile(file, changed);
    });
  }

  async function revalidate(name) {
    const version = saved(name) + 1;
    saves.set(name, version);
    const entries = [...open].filter(e => e.component === name);
    if (!entries.length) return;
    let grants = [];
    try { grants = (await resolve(name))?.dashboardApi ?? []; } catch {}
    if (saved(name) !== version) return;
    const actions = hostContext(name, grants).actions;
    const full = unrestrictedActions(grants);
    for (const entry of entries) {
      if (entry.read) {
        try {
          const current = unrestrictedActions(entry.read());
          if (!entry.full.some(action => !current.includes(action))) continue;
        } catch { /* The sandbox profile is missing, disabled or invalid. */ }
        entry.res.destroy();
      } else if (entry.full ? entry.full.some(p => !full.includes(p)) : hostGrantsLost(entry, actions)) {
        entry.res.destroy();
      }
    }
  }

  return {
    resolve,
    // `single` is the handler's one reading of the session mode for this request, so the pre-checks and the route
    // table never disagree about Origin's single-session metrics view.
    async admit(req, name, { single = false, grants } = {}) {
      const [{ dashboardRequestDecision }, { componentOwnsGroup }] = await Promise.all([
        core('dashboard-policy.js'), core('c4-group-scope.js'),
      ]);
      const { grant, reasonCode, groups } = dashboardRequestDecision(req.method, req.url, name, { singleSession: () => single, grants });
      if (!grant) return reasonCode;
      for (const group of groups ?? []) {
        if (!await componentOwnsGroup(name, group)) return 'CROSS_CHANNEL_FORBIDDEN';
      }
      return null;
    },
    track, revalidate,
  };
}
