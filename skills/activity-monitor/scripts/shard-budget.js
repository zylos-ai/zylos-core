import { DEFAULT_SHARD_BUDGET } from './shard-declaration.js';

/**
 * Token estimate for budget enforcement, calibrated against Codex's
 * per-hook cap: ~4 chars/token for ASCII (11,000 chars measured as 2,750
 * tokens) and ~1.34 chars/token for common CJK (8,000 chars measured as
 * 5,970 tokens); 1.3 is used so the estimate errs high, never low —
 * an underestimate here means Codex elides the shard mid-body.
 */
export function estimateTokens(text) {
  let ascii = 0;
  let other = 0;
  for (const ch of String(text)) {
    if (ch.codePointAt(0) <= 0x7f) ascii += 1;
    else other += 1;
  }
  return Math.ceil(ascii / 4 + other / 1.3);
}

export function withinBudget(text, budget = DEFAULT_SHARD_BUDGET) {
  return text.length <= budget.maxChars && estimateTokens(text) <= budget.maxTokens;
}

/**
 * Trim `text` from the tail until it satisfies both budget limits.
 */
export function fitToBudget(text, budget = DEFAULT_SHARD_BUDGET) {
  const original = String(text);
  if (withinBudget(original, budget)) {
    return { text: original, truncated: false, originalChars: original.length };
  }
  let keep = Math.min(original.length, Math.max(0, budget.maxChars));
  let slice = original.slice(0, keep);
  while (keep > 0 && estimateTokens(slice) > budget.maxTokens) {
    const ratio = budget.maxTokens / estimateTokens(slice);
    keep = Math.min(keep - 1, Math.floor(keep * ratio));
    slice = original.slice(0, Math.max(0, keep));
  }
  return { text: slice, truncated: true, originalChars: original.length };
}
