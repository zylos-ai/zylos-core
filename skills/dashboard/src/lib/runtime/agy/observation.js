const variant = /[\s-]+(low|medium|high|xhigh|max)$/;
const orchestratorIds = new Map([
  ['orchestrator-neon', 'gemini-pro-orchestrator-neon'],
  ['orchestrator-carbon', 'gemini-pro-orchestrator'],
  ['orchestrator-argon', 'gemini-pro-orchestrator-argon'],
]);

function normalizeLabel(label) {
  return label.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/-$/, '');
}

export function matchesObservation(observed, configured) {
  if (!configured?.model) return undefined;
  if (typeof observed?.model !== 'string' || !observed.model.trim()) return null;
  const label = normalizeLabel(observed.model);
  const identifier = orchestratorIds.get(label) ?? label;
  const embedded = variant.exec(identifier);
  const expectedEffort = configured.effort === 'not_applicable' ? null : configured.effort ?? null;
  const sampledEffort = typeof observed.effort === 'string' ? observed.effort.toLowerCase() : null;
  const effort = sampledEffort || embedded?.[1] || null;
  if ((embedded ? identifier.slice(0, embedded.index) : identifier) !== normalizeLabel(configured.model)) return false;
  if (expectedEffort && !effort) return null;
  if (embedded && sampledEffort && embedded[1] !== effort) return false;
  return effort === expectedEffort;
}
