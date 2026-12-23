// Dashboard permissions, grouped by the asset they cover. Component tiers also define the current profile limits.
// Labels live in i18n under wb.settings.keys.perm.<name> and wb.settings.keys.permGroup.<group>.
const standard = Object.freeze({ tier: 2, scoped: false, sensitive: false });
const ownChannel = Object.freeze({ tier: 2, scoped: true, sensitive: true });
const sensitive = Object.freeze({ ...standard, sensitive: true });
const high = Object.freeze({ ...sensitive, highSensitive: true });
const automatic = Object.freeze({ ...standard, hostDefault: true });

export const INFER_DEFAULT_QUOTA = Object.freeze({ rpm: 30, concurrency: 2 });
export const INFER_QUOTA_LIMITS = Object.freeze({
  rpm: Object.freeze({ min: 1, max: 600 }),
  concurrency: Object.freeze({ min: 1, max: 8 }),
});

// Never reuse the retired names conversations.write or stream.read: stored scopes may still contain them.
export const DASHBOARD_PERMISSIONS = Object.freeze({
  'instance.read': Object.freeze({ tier: 1, scoped: false, sensitive: false }),
  'instance.accounts': Object.freeze({ ...standard, componentOnly: true }),
  'instance.settings.request': Object.freeze({ ...automatic, componentOnly: true }),
  'instance.settings': sensitive,
  'instance.ops': sensitive,
  'groups.counts': automatic,
  'groups.read': ownChannel,
  'groups.control': ownChannel,
  'groups.settings': sensitive,
  'usage.read': automatic,
  'memory.list': standard,
  'memory.read': sensitive,
  'memory.write': high,
  'schedules.read': ownChannel,
  'schedules.write': high,
  'conversations.read': sensitive,
  'conversations.send': false,
  'conversations.mark_read': false,
  'terminal.read': sensitive,
  'terminal.control': false, // Permanently unavailable to components.
  'fleet.read': standard,
  'stt.use': automatic,
  'tts.use': automatic,
  'infer.use': Object.freeze({ ...automatic, quota: true }),
});

export const API_KEY_PERMISSIONS = Object.freeze(Object.entries(DASHBOARD_PERMISSIONS)
  .filter(([, entry]) => !entry?.componentOnly).map(([permission]) => permission));
const groups = new Map();
for (const permission of API_KEY_PERMISSIONS) {
  const group = permission.split('.')[0];
  if (!groups.has(group)) groups.set(group, []);
  groups.get(group).push(permission);
}
export const API_KEY_PERMISSION_GROUPS = Object.freeze([...groups].map(([group, permissions]) =>
  Object.freeze({ group, permissions: Object.freeze(permissions) })));

const KNOWN = new Set(API_KEY_PERMISSIONS);

/**
 * The stored form of a key scope: "read", "admin", or the permission names deduplicated, sorted and joined with
 * commas. Returns null for anything else (empty, unknown names, wrong type).
 */
export function normalizeApiKeyScope(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (text === 'read' || text === 'admin') return text;
  const names = text.split(',').map(name => name.trim());
  if (!text || names.some(name => !KNOWN.has(name))) return null;
  return [...new Set(names)].sort().join(',');
}

/** Recognized permissions in a stored custom scope. Presets are handled by callers. */
export function customScopePermissions(scope) {
  return typeof scope === 'string' ? scope.split(',').filter(name => KNOWN.has(name)) : [];
}
