export const DEFAULT_SHARD_BUDGET = Object.freeze({ maxChars: 10_000, maxTokens: 2_200 });
export const COMPONENT_ORDER_MIN = 10;
export const MAX_SHARD_NAME_LENGTH = 32;
export const CORE_SHARD_NAMES = Object.freeze({
  identity: 'identity',
  custom: 'custom',
  references: 'references',
  conversations: 'c4-conversations',
  onboarding: 'onboarding',
  hooks: 'component-hooks',
});
export const SIDE_EFFECT_NAMES = Object.freeze({ foreground: 'fg', startPrompt: 'start-prompt' });

const namePattern = new RegExp(`^[a-z0-9][a-z0-9_-]{0,${MAX_SHARD_NAME_LENGTH - 1}}$`);
const reservedNames = new Set([...Object.values(CORE_SHARD_NAMES), ...Object.values(SIDE_EFFECT_NAMES)]);

export function validateShardNameAndOrder(raw, takenNames) {
  const { name, order } = raw;
  if (typeof name !== 'string' || !namePattern.test(name)) {
    return `invalid shard name ${JSON.stringify(name)}`;
  }
  if (reservedNames.has(name)) return `shard name "${name}" is reserved for core shards`;
  if (takenNames.has(name)) return `duplicate shard name "${name}"`;
  if (!Number.isInteger(order) || order < COMPONENT_ORDER_MIN) {
    return `shard "${name}" order must be an integer >= ${COMPONENT_ORDER_MIN}`;
  }
  return null;
}

export function normalizeShardBudget(budget) {
  if (budget == null) return { ...DEFAULT_SHARD_BUDGET };
  if (typeof budget !== 'object') return null;
  const maxChars = budget.maxChars == null ? DEFAULT_SHARD_BUDGET.maxChars : Number(budget.maxChars);
  const maxTokens = budget.maxTokens == null ? DEFAULT_SHARD_BUDGET.maxTokens : Number(budget.maxTokens);
  if (!Number.isFinite(maxChars) || !Number.isFinite(maxTokens) || maxChars <= 0 || maxTokens <= 0) {
    return null;
  }
  return {
    maxChars: Math.min(Math.floor(maxChars), DEFAULT_SHARD_BUDGET.maxChars),
    maxTokens: Math.min(Math.floor(maxTokens), DEFAULT_SHARD_BUDGET.maxTokens),
  };
}

/**
 * Optional `independent` flag: the shard's output does not depend on any
 * earlier shard, so the orchestrator may compute it while it still waits for
 * its predecessor (only the computing moves; output order is unchanged).
 * Default off. Returns null for a value that is neither absent nor boolean;
 * callers keep the shard and treat it as not independent.
 */
export function normalizeShardIndependent(value) {
  if (value == null) return false;
  return typeof value === 'boolean' ? value : null;
}
