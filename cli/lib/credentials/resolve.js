export function resolveCredentialId({ overrides = [], defaults, runtime, group }) {
  const override = overrides.find(row => row.sessionGroup === group && row.runtime === runtime);
  if (override) return { id: override.credentialId, source: 'group' };
  if (defaults && Object.hasOwn(defaults, runtime)) return { id: defaults[runtime], source: 'default' };
  return { id: 'builtin', source: 'builtin' };
}
