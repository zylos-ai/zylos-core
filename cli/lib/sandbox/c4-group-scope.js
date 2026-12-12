import { parseSessionGroup } from '../../../skills/comm-bridge/scripts/c4-session-group.js';
import { readSessionMode } from '../config.js';

export async function componentOwnsGroup(component, group) {
  const parsed = typeof group === 'string' && parseSessionGroup(group);
  if (!parsed || parsed.namespace === 'origin') return false;
  const { getDb, getComponentByNamespace, getSessionHost } = await import('../../../skills/comm-bridge/scripts/c4-db.js');
  if (!getDb().prepare('SELECT 1 FROM group_heads WHERE session_group=?').get(group)) return false;
  return getComponentByNamespace(parsed.namespace) === component && !getSessionHost(group);
}

export async function resolveControlTarget(component, group) {
  const parsed = parseSessionGroup(group);
  if (!parsed) return null;

  let mode = {};
  try { mode = readSessionMode(); }
  catch { /* Keep the multi-session ownership checks when mode is unreadable. */ }
  if (mode.mode === 'single' && mode.keyPresent) {
    if (group === 'origin') return 'origin';
    const { getComponentByNamespace } = await import('../../../skills/comm-bridge/scripts/c4-db.js');
    return getComponentByNamespace(parsed.namespace) === component ? 'origin' : null;
  }

  if (!await componentOwnsGroup(component, group)) return null;
  if (mode.mode !== 'multi') {
    // getSessionHost hides hosting outside explicit multi mode. Keep enforcing
    // registered host assignments when falling back to multi-mode rules.
    const { getDb } = await import('../../../skills/comm-bridge/scripts/c4-db.js');
    if (getDb().prepare('SELECT 1 FROM session_hosts WHERE source_group=?').get(group)) return null;
  }
  return group;
}
