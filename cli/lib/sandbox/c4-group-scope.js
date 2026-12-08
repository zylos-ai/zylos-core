import { parseSessionGroup } from '../../../skills/comm-bridge/scripts/c4-session-group.js';

export async function componentOwnsGroup(component, group) {
  const parsed = typeof group === 'string' && parseSessionGroup(group);
  if (!parsed || parsed.namespace === 'origin') return false;
  const { getDb, getComponentByNamespace, getSessionHost } = await import('../../../skills/comm-bridge/scripts/c4-db.js');
  if (!getDb().prepare('SELECT 1 FROM group_heads WHERE session_group=?').get(group)) return false;
  return getComponentByNamespace(parsed.namespace) === component && !getSessionHost(group);
}
