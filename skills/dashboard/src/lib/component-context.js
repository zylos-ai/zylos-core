import { unrestrictedActions } from '../../public/js/wb/dashboard-routes.js';

const requests = new WeakMap();
const refreshers = new WeakMap();

function principal(name, grants, read) {
  const scope = unrestrictedActions(grants).sort().join(',');
  const context = { kind: 'api', principalId: 'component:' + name, scope };
  Object.defineProperties(context, {
    component: { value: name },
    inferQuota: { value: grants.find(grant => grant.action === 'infer.use')?.quota },
  });
  refreshers.set(context, read);
  return context;
}

export function attachComponent(req, name, grants, read) {
  requests.set(req, principal(name, grants, read));
}

export const componentContext = req => requests.get(req);

export function refreshComponent(context) {
  try {
    const read = refreshers.get(context);
    const grants = read();
    return principal(context.component, grants, read);
  } catch { return null; }
}
