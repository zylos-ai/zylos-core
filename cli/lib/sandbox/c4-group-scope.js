import { parseSessionGroup } from '../../../skills/comm-bridge/scripts/c4-session-group.js';
import { readSessionMode } from '../config.js';

function existsForComponent(store, component, group, namespace) {
  return namespace !== 'origin' && store.getComponentByNamespace(namespace) === component &&
    Boolean(store.getDb().prepare('SELECT 1 FROM group_heads WHERE session_group=?').get(group));
}

export async function componentOwnsGroup(component, group) {
  const parsed = parseSessionGroup(group);
  if (!parsed) return false;
  const store = await import('../../../skills/comm-bridge/scripts/c4-db.js');
  return existsForComponent(store, component, group, parsed.namespace) && !store.getSessionHost(group);
}

export async function resolveControlTarget(component, group) {
  const parsed = parseSessionGroup(group);
  if (!parsed) return null;

  let mode = {};
  try { mode = readSessionMode(); }
  catch { /* Keep the multi-session ownership checks when mode is unreadable. */ }
  const store = await import('../../../skills/comm-bridge/scripts/c4-db.js');
  if (mode.mode === 'single' && mode.keyPresent) {
    return group === 'origin' || store.getComponentByNamespace(parsed.namespace) === component
      ? { sessionGroup: 'origin' } : null;
  }

  if (!existsForComponent(store, component, group, parsed.namespace)) return null;
  const host = store.getDb().prepare('SELECT target_group FROM session_hosts WHERE source_group=?').get(group)?.target_group;
  // Honor the boundary even when falling back to multi-session rules without an explicit mode.
  if (host && mode.mode !== 'multi') return null;
  return host ? { sessionGroup: host, hostedSource: group } : { sessionGroup: group };
}

export function controlGrant(target) {
  return target.hostedSource ? { source: 'hostedControl', key: target.hostedSource } : { source: 'control', key: 'enqueue' };
}
