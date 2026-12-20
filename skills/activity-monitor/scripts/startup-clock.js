/**
 * Session-start clock: every startup deadline derived from the chain length.
 *
 * Generated content shards share a result deadline and stagger their bounded
 * predecessor waits. Legacy commands use the original ladder. Hook timeouts
 * and the router's READY window use the same clock as the hook processes.
 *
 * Kept free of runtime and registry imports so CLI modules (hook sync, Codex
 * hook install) and the router can import it.
 */
import { DEFAULT_T_LINK_MS, ladderDeadlineMs } from './shard-sequencer.js';

// Floor for every shard process's backstop, measured from process start.
export const DEFAULT_TOTAL_BUDGET_MS = 17_000;
// Maximum time assigned to a content emitter.
export const SHARD_EMIT_BUDGET_MS = 5_500;
export const SHARD_PAYLOAD_TIMEOUT_MS = 3_000;
const SHARD_HANDOFF_RESERVE_MS = 250;
const SHARD_GATE_STEP_MS = 500;
export const STARTUP_FIXED_BOUNDARIES = 4;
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

/** Original ladder for legacy commands without a generated slot. */
export function legacyContentShardBackstopMs(chainIndex, {
  linkMs = DEFAULT_T_LINK_MS,
  emitBudgetMs = SHARD_EMIT_BUDGET_MS,
  marginMs = SHARD_BACKSTOP_MARGIN_MS,
} = {}) {
  return Math.max(DEFAULT_TOTAL_BUDGET_MS, ladderDeadlineMs(chainIndex, linkMs) + emitBudgetMs + marginMs);
}

/** Deadlines measured from the start of each generated content hook. */
export function contentShardDeadlinesMs(chainLength, before, {
  linkMs = DEFAULT_T_LINK_MS,
  emitBudgetMs = SHARD_EMIT_BUDGET_MS,
  fixedBoundaries = 0,
} = {}) {
  const computeMs = ladderDeadlineMs(chainLength - 1, linkMs) + emitBudgetMs;
  const resultMs = Math.max(
    computeMs + chainLength * SHARD_HANDOFF_RESERVE_MS,
    DEFAULT_TOTAL_BUDGET_MS - SHARD_BACKSTOP_MARGIN_MS,
  );
  return {
    resultMs,
    computeMs,
    gateMs: resultMs + before * SHARD_GATE_STEP_MS + fixedBoundaries * SHARD_BACKSTOP_MARGIN_MS,
  };
}

export function contentShardBackstopMs(chainLength, before, {
  marginMs = SHARD_BACKSTOP_MARGIN_MS,
  ...options
} = {}) {
  const { gateMs } = contentShardDeadlinesMs(chainLength, before, options);
  return Math.max(DEFAULT_TOTAL_BUDGET_MS, gateMs + marginMs);
}

export function startPromptWaitMs(chainLength, options) {
  if (chainLength === 0) return 0;
  const { gateMs } = contentShardDeadlinesMs(chainLength, chainLength - 1, {
    ...options, fixedBoundaries: Math.min(STARTUP_FIXED_BOUNDARIES, chainLength - 1),
  });
  return gateMs + SHARD_HANDOFF_RESERVE_MS;
}

/** Backstop for the chain-tail wait and the READY publication step. */
export function startPromptBackstopMs(chainLength, {
  linkMs = DEFAULT_T_LINK_MS,
  budgets = { startupPrompt: STARTUP_PROMPT_BUDGET_MS },
  marginMs = SHARD_BACKSTOP_MARGIN_MS,
  legacy = false,
} = {}) {
  const waitMs = legacy ? ladderDeadlineMs(chainLength, linkMs) : startPromptWaitMs(chainLength, { linkMs });
  return Math.max(DEFAULT_TOTAL_BUDGET_MS, waitMs + budgets.startupPrompt + marginMs);
}

/**
 * Backstop for any `--shard` process, by its role in the chain: a content
 * shard by its position and chain length, start-prompt by the chain length, anything else
 * (foreground, unknown) the floor.
 */
export function shardBackstopMs({ kind, before, fixedBoundaries, chainLength, startPrompt = false }, options = {}) {
  if (kind === 'content') return contentShardBackstopMs(chainLength, before, { ...options, fixedBoundaries });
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
