/**
 * Session-start clock: every startup deadline derived from the chain length.
 *
 * SessionStart runs one hook process per shard (see shard-sequencer.js). A
 * content shard at 0-based position k may wait up to ladderDeadlineMs(k) for
 * its predecessor and then emit for up to SHARD_EMIT_BUDGET_MS; the
 * readiness-publishing start-prompt shard waits for the whole chain and then
 * runs its own step. Each process's backstop, the runtime hook timeouts and the
 * router's READY window are all computed here from that one ladder, so adding
 * shards moves every deadline together instead of needing fixed numbers to be
 * retuned.
 *
 * Kept free of runtime and registry imports so CLI modules (hook sync, Codex
 * hook install) and the router can import it.
 */
import { DEFAULT_T_LINK_MS, ladderDeadlineMs } from './shard-sequencer.js';

// Floor for every shard process's backstop, measured from process start.
export const DEFAULT_TOTAL_BUDGET_MS = 17_000;
// A content shard's emitter budget once its predecessor has spoken.
export const SHARD_EMIT_BUDGET_MS = 5_500;
// The start-prompt shard's own step after the chain tail (enqueue + READY).
export const STARTUP_PROMPT_BUDGET_MS = 3_000;
// Headroom above a shard's legitimate wait + work: process exit, diagnostics.
export const SHARD_BACKSTOP_MARGIN_MS = 1_000;
// Upper bound on how long a firing backstop waits for an in-flight readiness
// publication (see exit-guard.js) before exiting anyway.
export const EXIT_CRITICAL_GRACE_MS = 2_000;
// A runtime hook timeout must sit above the backstop and grace, so our own
// backstop (which lets a READY write finish) always runs before the runtime
// kills the hook.
export const HOOK_TIMEOUT_MARGIN_MS = 1_000;

/** Backstop for the content shard at 0-based chain position `chainIndex`. */
export function contentShardBackstopMs(chainIndex, {
  linkMs = DEFAULT_T_LINK_MS,
  emitBudgetMs = SHARD_EMIT_BUDGET_MS,
  marginMs = SHARD_BACKSTOP_MARGIN_MS,
} = {}) {
  return Math.max(DEFAULT_TOTAL_BUDGET_MS, ladderDeadlineMs(chainIndex, linkMs) + emitBudgetMs + marginMs);
}

/**
 * Backstop for the readiness-publishing (start-prompt) shard: the chain-tail
 * ladder wait, plus its step budget, plus the margin. Never below the floor.
 */
export function startPromptBackstopMs(chainLength, {
  linkMs = DEFAULT_T_LINK_MS,
  budgets = { startupPrompt: STARTUP_PROMPT_BUDGET_MS },
  marginMs = SHARD_BACKSTOP_MARGIN_MS,
} = {}) {
  return Math.max(DEFAULT_TOTAL_BUDGET_MS, ladderDeadlineMs(chainLength, linkMs) + budgets.startupPrompt + marginMs);
}

/**
 * Backstop for any `--shard` process, by its role in the chain: a content
 * shard by its position, start-prompt by the chain length, anything else
 * (foreground, unknown) the floor.
 */
export function shardBackstopMs({ kind, chainIndex, chainLength, startPrompt = false }, options = {}) {
  if (kind === 'content' && Number.isInteger(chainIndex)) return contentShardBackstopMs(chainIndex, options);
  if (startPrompt) return startPromptBackstopMs(chainLength, options);
  return DEFAULT_TOTAL_BUDGET_MS;
}

/** Runtime hook timeout (whole seconds) for a hook process with this backstop. */
export function hookTimeoutSeconds(backstopMs, {
  graceMs = EXIT_CRITICAL_GRACE_MS,
  marginMs = HOOK_TIMEOUT_MARGIN_MS,
} = {}) {
  return Math.ceil((backstopMs + graceMs + marginMs) / 1000);
}

/**
 * Latest moment, measured from the start of SessionStart, at which the hooks
 * can still publish READY: the start-prompt backstop plus the exit-critical
 * grace. A runtime that runs the whole chain in one hook process declares that
 * process's budget instead (runtime adapter `hooks.sessionStartBudgetMs`); its
 * window is that budget plus the grace.
 */
export function readyWindowMs(chainLength, {
  wholeChainBudgetMs = null,
  linkMs = DEFAULT_T_LINK_MS,
  graceMs = EXIT_CRITICAL_GRACE_MS,
} = {}) {
  if (Number.isFinite(wholeChainBudgetMs) && wholeChainBudgetMs > 0) return wholeChainBudgetMs + graceMs;
  return startPromptBackstopMs(chainLength, { linkMs }) + graceMs;
}
