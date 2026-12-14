#!/usr/bin/env node
/**
 * SessionStart orchestrator.
 *
 * `--shard <name>` emits an injection shard or runs a side-effect step.
 * Each shard gets its own hook stdout budget, and the sequencer pins the
 * injection order to the chain order (see shard-sequencer.js).
 */

import fs from 'node:fs';
import { shardHeader, predecessorWaitNote } from './shard-format.js';
export { shardHeader } from './shard-format.js';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { isMainModule } from './is-main-module.js';
import { formatSection } from '../../comm-bridge/scripts/session-format.js';
import {
  SIDE_EFFECT_NAMES,
  estimateTokens,
  fitToBudget,
  resolveShard,
  withinBudget,
} from './shard-registry.js';
import {
  ladderDeadlineMs,
  perUserSuffix,
  sweepStaleFlags,
  tLinkMs,
  waitForFlag,
  writeFlag,
} from './shard-sequencer.js';
import { exitCriticalInFlight } from './exit-guard.js';

export const DEFAULT_TOTAL_BUDGET_MS = 17_000;
export const STEP_BUDGETS_MS = {
  memoryInject: 5_500,
  c4SessionInit: 5_500,
  foreground: 3_000,
  startupPrompt: 3_000,
};
export const SHARD_EMIT_BUDGET_MS = 5_500;
// Per-user root for the same reason as the flag root (see perUserSuffix in
// shard-sequencer.js): a fixed name under shared /tmp is unwritable for the
// second zylos user on a multi-user host.
const SPILL_ROOT_NAME = `zylos-shard-spill-${perUserSuffix()}`;

// The start-prompt shard publishes readiness only after waiting for the chain
// tail, so its backstop must cover that ladder wait plus its own step budget.
export const START_PROMPT_BACKSTOP_MARGIN_MS = 1_000;
// Upper bound on how long a firing backstop waits for an in-flight readiness
// publication (see exit-guard.js) before exiting anyway.
export const EXIT_CRITICAL_GRACE_MS = 2_000;

/**
 * Total backstop for the readiness-publishing (start-prompt) shard process:
 * the chain-tail ladder deadline it may legitimately wait, plus the
 * startup-prompt step budget, plus a margin. Never below the default.
 */
export function startPromptBackstopMs(chainLength, {
  linkMs = tLinkMs(),
  budgets = STEP_BUDGETS_MS,
  marginMs = START_PROMPT_BACKSTOP_MARGIN_MS,
} = {}) {
  return Math.max(
    DEFAULT_TOTAL_BUDGET_MS,
    ladderDeadlineMs(chainLength, linkMs) + budgets.startupPrompt + marginMs,
  );
}

/**
 * Process-wide backstop measured from installation. `extendTo(totalMs)` moves
 * the deadline later (never earlier), still measured from installation. When
 * it fires while exit-critical work is in flight, it defers the exit until
 * that work settles, bounded by `graceMs`.
 */
export function installProcessBackstop({
  totalBudgetMs = DEFAULT_TOTAL_BUDGET_MS,
  exit = process.exit,
  now = Date.now,
  inFlight = exitCriticalInFlight,
  graceMs = EXIT_CRITICAL_GRACE_MS,
} = {}) {
  const startedAt = now();
  let deadlineMs = totalBudgetMs;
  let timer = null;
  let cleared = false;
  let exited = false;
  const exitOnce = () => {
    if (exited || cleared) return;
    exited = true;
    exit(0);
  };
  const fire = () => {
    timer = null;
    console.error(`[session-start-orchestrator] total budget ${deadlineMs}ms exceeded; exiting`);
    const pending = inFlight?.();
    if (!pending) {
      exitOnce();
      return;
    }
    console.error(`[session-start-orchestrator] deferring exit up to ${graceMs}ms for in-flight readiness publication`);
    const grace = setTimeout(exitOnce, graceMs);
    grace.unref?.();
    Promise.resolve(pending).catch(() => {}).finally(() => {
      clearTimeout(grace);
      exitOnce();
    });
  };
  const schedule = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(fire, Math.max(0, startedAt + deadlineMs - now()));
    timer.unref?.();
  };
  schedule();
  return {
    get startedAt() { return startedAt; },
    get deadlineMs() { return deadlineMs; },
    extendTo(totalMs) {
      if (cleared || exited || !timer || !(totalMs > deadlineMs)) return;
      deadlineMs = totalMs;
      schedule();
    },
    clear() {
      cleared = true;
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}

export function writeAllSync(fd, text, {
  writeSync = fs.writeSync,
} = {}) {
  const buffer = Buffer.isBuffer(text) ? text : Buffer.from(String(text));
  let offset = 0;
  while (offset < buffer.length) {
    try {
      const written = writeSync(fd, buffer, offset, buffer.length - offset);
      if (written <= 0) {
        throw new Error(`writeSync made no progress at offset ${offset}`);
      }
      offset += written;
    } catch (error) {
      if (error?.code === 'EAGAIN') continue;
      throw error;
    }
  }
  return offset;
}

export function readStdinPayload({
  stdin = process.stdin,
  timeoutMs = 500,
} = {}) {
  return new Promise((resolve) => {
    let input = '';
    let done = false;
    const finish = (payload) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      stdin.off?.('data', onData);
      stdin.off?.('end', onEnd);
      stdin.pause?.();
      stdin.unref?.();
      resolve(payload);
    };
    const onData = chunk => { input += chunk; };
    const onEnd = () => {
      try {
        finish(JSON.parse(input || '{}'));
      } catch {
        finish({});
      }
    };
    const timer = setTimeout(() => finish({}), timeoutMs);
    timer.unref?.();
    stdin.setEncoding?.('utf8');
    stdin.on?.('data', onData);
    stdin.on?.('end', onEnd);
  });
}

async function logStep({ name, source, status, durationMs, stdoutBytes = 0, extra, error }) {
  try {
    const { logHookTiming } = await import('../../comm-bridge/scripts/c4-diagnostic.js');
    const detail = [
      `session-start-orchestrator:${name}`,
      source ? `[${source}]` : '',
      `status=${status}`,
      `stdout=${stdoutBytes}`,
      extra || '',
      error ? `error=${String(error.message || error).replace(/\s+/g, '_').slice(0, 120)}` : '',
    ].filter(Boolean).join(':');
    logHookTiming(detail, durationMs);
  } catch {
    // Diagnostics are best-effort.
  }
}

function withTimeout(promise, timeoutMs, label, controller) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`${label} timed out after ${timeoutMs}ms`);
      controller?.abort(error);
      reject(error);
    }, timeoutMs);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export async function runStep({
  name,
  source,
  budgetMs,
  action,
  writeStdout = false,
  extra,
  stdout = process.stdout,
  writeSync = fs.writeSync,
}) {
  const startMs = Date.now();
  try {
    const output = await withTimeout(Promise.resolve().then(action), budgetMs, name);
    const text = output == null ? '' : String(output);
    if (writeStdout && text.length > 0) {
      writeAllSync(stdout.fd ?? 1, text, { writeSync });
    }
    await logStep({
      name,
      source,
      status: 'ok',
      durationMs: Date.now() - startMs,
      stdoutBytes: writeStdout ? Buffer.byteLength(text) : 0,
      extra,
    });
    return { ok: true, output: text };
  } catch (error) {
    const timedOut = /timed out/.test(String(error?.message || error));
    console.error(`[session-start-orchestrator] step "${name}" ${timedOut ? 'timed out' : 'failed'} (${Date.now() - startMs}ms): ${error?.message || error}`);
    // For context-producing steps, make the failure visible in the injected
    // stream instead of silently dropping the section — otherwise a failed
    // step reads as "this context simply doesn't exist".
    if (writeStdout) {
      const notice = formatSection(
        `${name.toUpperCase()} UNAVAILABLE`,
        `session-start step "${name}" ${timedOut ? 'timed out' : 'failed'}: ${error?.message || error}`,
      );
      writeAllSync(stdout.fd ?? 1, `${notice}\n`, { writeSync });
    }
    await logStep({
      name,
      source,
      status: timedOut ? 'timeout' : 'failed',
      durationMs: Date.now() - startMs,
      extra,
      error,
    });
    return { ok: false, error };
  }
}

async function runMemoryInject(payload) {
  const { injectMemory } = await import('../../zylos-memory/scripts/session-start-inject.js');
  return injectMemory(payload);
}

async function runC4SessionInit(payload) {
  const { initC4Session } = await import('../../comm-bridge/scripts/c4-session-init.js');
  return initC4Session(payload);
}

async function runForeground(payload) {
  const { handleSessionForeground } = await import('./session-foreground.js');
  return handleSessionForeground(payload);
}

async function runStartupPrompt(payload) {
  const { isSubsession } = await import('./bootstrap-identity.js');
  if (!['startup', 'clear'].includes(payload?.source) || !payload?.session_id || isSubsession(payload)) return;
  const { publishBootstrapReady } = await import('./bootstrap-ready.js');
  if (!process.env.ZYLOS_RUN_ID) {
    const { enqueueStartupPrompt } = await import('./session-start-prompt.js');
    return enqueueStartupPrompt(payload?.source || null);
  }
  return publishBootstrapReady(payload);
}

async function runChainStart(payload, window) {
  if (!process.env.ZYLOS_RUN_ID) return { skipped: true, reason: 'identity_missing' };
  const { publishChainStart } = await import('./bootstrap-chain.js');
  return publishChainStart(payload, window);
}

export async function runSessionStartOrchestrator(payload = {}, {
  totalBudgetMs = DEFAULT_TOTAL_BUDGET_MS,
  budgets = STEP_BUDGETS_MS,
  stdout = process.stdout,
  writeSync = fs.writeSync,
  actions = {
    memoryInject: runMemoryInject,
    c4SessionInit: runC4SessionInit,
    foreground: runForeground,
    startupPrompt: runStartupPrompt,
    chainStart: runChainStart,
  },
} = {}) {
  const source = payload?.source || null;
  const backstop = installProcessBackstop({ totalBudgetMs });

  try {
    await runStep({
      name: 'memory-inject',
      source,
      budgetMs: budgets.memoryInject,
      action: () => actions.memoryInject(payload),
      writeStdout: true,
      stdout,
      writeSync,
    });

    await runStep({
      name: 'c4-session-init',
      source,
      budgetMs: budgets.c4SessionInit,
      action: () => actions.c4SessionInit(payload),
      writeStdout: true,
      stdout,
      writeSync,
    });

    const sideEffects = [
      runStep({
        name: 'session-foreground',
        source,
        budgetMs: budgets.foreground,
        action: () => actions.foreground(payload),
      }),
    ];

    if (source === 'compact') {
      await logStep({
        name: 'session-start-prompt',
        source,
        status: 'skipped',
        durationMs: 0,
      });
    } else {
      sideEffects.push(runStep({
        name: 'session-start-prompt',
        source,
        budgetMs: budgets.startupPrompt,
        action: () => actions.startupPrompt(payload),
      }));
    }

    await Promise.all(sideEffects);
  } finally {
    backstop.clear();
  }
}

export function shardSpillPath(sessionId, shardName, { tmpdir = os.tmpdir() } = {}) {
  const cleaned = String(sessionId || 'nosession').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 128);
  return path.join(tmpdir, SPILL_ROOT_NAME, cleaned, `${shardName}.txt`);
}

/**
 * Compose a shard's stdout under its dual budget (chars for Claude's 10K
 * persist threshold, estimated tokens for Codex's elision threshold). Over
 * budget → keep the header, trim the body tail, and point at the spilled
 * full copy so nothing is lost.
 */
export function composeShardOutput({ header, body, budget, spillPath }) {
  const trimmedBody = (body == null ? '' : String(body)).trim();
  const full = trimmedBody ? `${header}\n${trimmedBody}\n` : `${header}\n`;
  if (withinBudget(full, budget)) {
    return { output: full, truncated: false };
  }

  const notice = keptChars =>
    `[shard output truncated: exceeds startup display limit; showing ${keptChars} of ${trimmedBody.length} chars. Read the full copy first: ${spillPath}]`;
  const worstOverhead = `${header}\n${notice(trimmedBody.length)}\n\n`;
  const fit = fitToBudget(trimmedBody, {
    maxChars: Math.max(0, budget.maxChars - worstOverhead.length),
    maxTokens: Math.max(0, budget.maxTokens - estimateTokens(worstOverhead)),
  });
  return {
    output: `${header}\n${notice(fit.text.length)}\n${fit.text}\n`,
    truncated: true,
    fullBody: trimmedBody,
  };
}

async function runShardSideEffect(name, payload, {
  source,
  budgets,
  actions,
  chain,
  sessionId,
  linkMs,
  waitForFlagImpl,
  sequencerOptions = {},
  backstop,
}) {
  if (name === SIDE_EFFECT_NAMES.foreground) {
    await runStep({
      name: 'session-foreground',
      source,
      budgetMs: budgets.foreground,
      action: () => actions.foreground(payload),
    });
    return;
  }

  // start-prompt: the startup prompt must be enqueued only after the
  // injection chain has finished, or the agent starts acting with no memory
  // in context. Wait on the last in-chain shard's flag; fail open past the
  // chain-tail deadline so the prompt is never permanently withheld.
  if (source === 'compact') {
    await logStep({ name: 'session-start-prompt', source, status: 'skipped', durationMs: 0 });
    return;
  }

  // This process publishes readiness, so the default backstop (sized for
  // content shards) must not kill it during its legitimate chain-tail wait or
  // its own step: extend it to the ladder deadline + step budget + margin.
  backstop?.extendTo(startPromptBackstopMs(chain.length, { linkMs, budgets }));
  // Tell the router when this hook's window started and how long it is, so its
  // READY deadline is measured from here rather than from the launch (the gap
  // is runtime start-up and varies by host and load). Best effort: without the
  // record the router keeps its fixed deadline.
  try {
    const startedAt = backstop?.startedAt ?? Date.now();
    const deadlineMs = backstop?.deadlineMs ?? startPromptBackstopMs(chain.length, { linkMs, budgets });
    await actions.chainStart?.(payload, { startedAt, windowMs: deadlineMs + EXIT_CRITICAL_GRACE_MS });
  } catch (error) {
    console.error(`[session-start-orchestrator] chain-start record failed: ${error.message}`);
  }

  let waitExtra = '';
  const tail = chain.at(-1);
  if (tail && sessionId) {
    const wait = await waitForFlagImpl(sessionId, tail.name, {
      deadlineMs: ladderDeadlineMs(chain.length, linkMs),
      ...sequencerOptions,
    });
    waitExtra = `wait=${wait.ok ? 'ok' : 'timeout'}:${wait.waitedMs}`;
  }
  await runStep({
    name: 'session-start-prompt',
    source,
    budgetMs: budgets.startupPrompt,
    extra: waitExtra,
    action: () => actions.startupPrompt(payload),
  });
}

/**
 * `--shard <name>` entry point: emit one content shard (predecessor wait →
 * emit → budgeted stdout → completion flag) or run one side-effect step.
 * Every failure path is fail-open — a shard-mode process must never block
 * session start or exit non-zero.
 */
export async function runSessionStartShard(name, payload = {}, {
  budgets = STEP_BUDGETS_MS,
  emitBudgetMs = SHARD_EMIT_BUDGET_MS,
  stdout = process.stdout,
  zylosDir,
  tmpdir,
  linkMs = tLinkMs(),
  resolveShardImpl = resolveShard,
  waitForFlagImpl = waitForFlag,
  writeFlagImpl = writeFlag,
  registerExitFlagImpl = fn => process.once('exit', fn),
  backstop = null,
  actions = {
    foreground: runForeground,
    startupPrompt: runStartupPrompt,
    chainStart: runChainStart,
  },
} = {}) {
  const source = payload?.source || null;
  const sessionId = typeof payload?.session_id === 'string' && payload.session_id ? payload.session_id : null;
  const sequencerOptions = tmpdir ? { tmpdir } : {};

  try {
    sweepStaleFlags(sequencerOptions);
  } catch { /* best-effort janitor */ }

  const resolved = resolveShardImpl(name, zylosDir ? { zylosDir } : {});
  if (!resolved) {
    console.error(`[session-start-orchestrator] unknown shard "${name}"; emitting nothing (fail-open)`);
    await logStep({ name: `shard-${name}`, source, status: 'unknown-shard', durationMs: 0 });
    return;
  }
  for (const warning of resolved.warnings || []) {
    console.error(`[session-start-orchestrator] shard declaration warning: ${warning}`);
  }

  if (resolved.kind === 'side-effect') {
    await runShardSideEffect(name, payload, {
      source,
      budgets,
      actions,
      chain: resolved.chain,
      sessionId,
      linkMs,
      waitForFlagImpl,
      sequencerOptions,
      backstop,
    });
    return;
  }

  const { shard, chain } = resolved;
  const startMs = Date.now();

  // Serialize: wait for the predecessor's flag with this shard's ladder
  // deadline. No session id means no isolation key, so skip serialization
  // entirely rather than risk cross-session flag poisoning.
  let waitNote = '';
  let waitExtra = 'wait=none';
  const predecessor = shard.chainIndex > 0 ? chain[shard.chainIndex - 1] : null;
  if (predecessor && sessionId) {
    const wait = await waitForFlagImpl(sessionId, predecessor.name, {
      deadlineMs: ladderDeadlineMs(shard.chainIndex, linkMs),
      ...sequencerOptions,
    });
    waitExtra = `wait=${wait.ok ? 'ok' : 'timeout'}:${wait.waitedMs}`;
    if (!wait.ok) waitNote = predecessorWaitNote(predecessor.name, wait.waitedMs);
  } else if (!sessionId) {
    console.error(`[session-start-orchestrator] shard "${name}": no session_id in hook payload; emitting without serialization`);
  }

  let body = '';
  let status = 'ok';
  let error = null;
  try {
    const controller = new AbortController();
    const deadline = performance.now() + emitBudgetMs;
    const emit = Promise.resolve().then(() => shard.emit(payload, { deadline, signal: controller.signal }));
    const output = await withTimeout(emit, emitBudgetMs, name, controller);
    body = output == null ? '' : String(output);
  } catch (err) {
    // Keep the failure visible in the injected stream (and keep the [k/N]
    // numbering intact) instead of silently dropping the section.
    error = err;
    status = /timed out/.test(String(err?.message || err)) ? 'timeout' : 'failed';
    body = formatSection(
      `${name.toUpperCase()} UNAVAILABLE`,
      `session-start shard "${name}" ${status === 'timeout' ? 'timed out' : 'failed'}: ${err?.message || err}`,
    );
  }

  const header = shardHeader({
    position: shard.chainIndex + 1,
    total: chain.length,
    name: shard.name,
    waitNote,
  });
  const spillPath = shardSpillPath(sessionId, shard.name, sequencerOptions);
  const composed = composeShardOutput({ header, body, budget: shard.budget, spillPath });
  if (composed.truncated) {
    try {
      fs.mkdirSync(path.dirname(spillPath), { recursive: true });
      fs.writeFileSync(spillPath, composed.fullBody);
    } catch (spillError) {
      console.error(`[session-start-orchestrator] shard "${name}": failed to spill full output: ${spillError.message}`);
    }
  }

  writeAllSync(stdout.fd ?? 1, composed.output);

  // The flag is the "injected" signal successors serialize on, and it must
  // mark this PROCESS's completion, not its stdout write: the runtime
  // attaches hook output in process-exit order, and after stdout there is
  // still a tail (diagnostics below, event-loop drain of whatever the
  // emitter imported). An ultra-cheap successor can detect an early flag,
  // emit, and exit inside that tail, deterministically inverting the link
  // (observed: the 3-line custom emitter overtaking identity in every
  // sandbox run). Deferring the flag to the exit hook shrinks the
  // predecessor's post-flag tail to ~0ms, while a successor's post-detect
  // path always includes at least its emitter import + emit + diagnostics.
  // An emitter failure still flags: the failure notice was emitted in this
  // shard's slot, so successors must not burn their ladder deadline waiting
  // for a shard that already spoke.
  if (sessionId) {
    registerExitFlagImpl(() => writeFlagImpl(sessionId, shard.name, sequencerOptions));
  }

  await logStep({
    name: `shard-${shard.name}`,
    source,
    status,
    durationMs: Date.now() - startMs,
    stdoutBytes: Buffer.byteLength(composed.output),
    extra: [waitExtra, composed.truncated ? 'truncated=1' : ''].filter(Boolean).join(':'),
    error,
  });
}

export function parseShardArg(argv) {
  const index = argv.indexOf('--shard');
  if (index === -1) return null;
  return argv[index + 1] || null;
}

/**
 * One `--shard` hook process: install the default backstop, read the hook
 * payload, run the shard (which may extend the backstop), then disarm it.
 */
export async function runShardProcess(shardName, {
  readPayload = readStdinPayload,
  backstopOptions = {},
  shardOptions = {},
} = {}) {
  const backstop = installProcessBackstop(backstopOptions);
  try {
    const payload = await readPayload();
    await runSessionStartShard(shardName, payload, { ...shardOptions, backstop });
  } finally {
    backstop.clear();
  }
}

async function main() {
  const shardName = parseShardArg(process.argv.slice(2));
  if (!shardName) return;
  await runShardProcess(shardName);
}

if (isMainModule(import.meta.url)) {
  main().catch((error) => {
    console.error(`[session-start-orchestrator] fatal: ${error?.stack || error?.message || error}`);
    process.exitCode = 0;
  });
}
