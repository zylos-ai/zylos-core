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
import { setTimeout as sleep } from 'node:timers/promises';
import { isMainModule } from './is-main-module.js';
import { formatSection } from '../../comm-bridge/scripts/session-format.js';
import {
  estimateTokens,
  fitToBudget,
  withinBudget,
} from './shard-budget.js';
import { CORE_SHARD_NAMES, SIDE_EFFECT_NAMES, MAX_SHARD_NAME_LENGTH, normalizeShardBudget } from './shard-declaration.js';
import {
  consumeShardResult, markShardEmitted, publishShardResult, readShardRequest, shardHasEmitted,
  shardProcessExited, shardResultDirectory,
} from './shard-results.js';
import {
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_T_LINK_MS,
  ladderDeadlineMs,
  perUserSuffix,
  sweepStaleFlags,
  waitForFlag,
  writeFlag,
} from './shard-sequencer.js';
import { exitCriticalInFlight } from './exit-guard.js';
import {
  DEFAULT_TOTAL_BUDGET_MS,
  EXIT_CRITICAL_GRACE_MS,
  SHARD_EMIT_BUDGET_MS,
  SHARD_EMITTED_EXIT_GRACE_MS,
  SHARD_PAYLOAD_TIMEOUT_MS,
  STARTUP_PROMPT_BUDGET_MS,
  contentShardBackstopMs,
  contentShardDeadlinesMs,
  legacyContentShardBackstopMs,
  startPromptBackstopMs,
  startPromptWaitMs,
} from './startup-clock.js';

// Every startup deadline is derived from the chain length in startup-clock.js.
export {
  DEFAULT_TOTAL_BUDGET_MS,
  EXIT_CRITICAL_GRACE_MS,
  SHARD_EMIT_BUDGET_MS,
  legacyContentShardBackstopMs,
  startPromptBackstopMs,
} from './startup-clock.js';
export const STEP_BUDGETS_MS = {
  memoryInject: 5_500,
  c4SessionInit: 5_500,
  foreground: 3_000,
  startupPrompt: STARTUP_PROMPT_BUDGET_MS,
};
// Per-user root for the same reason as the flag root (see perUserSuffix in
// shard-sequencer.js): a fixed name under shared /tmp is unwritable for the
// second zylos user on a multi-user host.
const SPILL_ROOT_NAME = `zylos-shard-spill-${perUserSuffix()}`;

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
  onTimeout,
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
    const timer = setTimeout(() => {
      finish({});
      onTimeout?.();
    }, timeoutMs);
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

function withTimeout(promise, timeoutMs, label, controller, { keepAlive = false } = {}) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`${label} timed out after ${timeoutMs}ms`);
      controller?.abort(error);
      reject(error);
    }, timeoutMs);
    if (!keepAlive) timer.unref?.();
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
  chainLength,
  tailName,
  legacy = true,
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
  backstop?.extendTo(startPromptBackstopMs(chainLength, { linkMs, budgets, legacy }));
  let waitExtra = '';
  if (tailName && sessionId) {
    const waitMs = legacy ? ladderDeadlineMs(chainLength, linkMs) : startPromptWaitMs(chainLength, { linkMs });
    const elapsedMs = !legacy && backstop ? Date.now() - backstop.startedAt : 0;
    const wait = await waitForFlagImpl(sessionId, tailName, {
      deadlineMs: Math.max(0, waitMs - elapsedMs),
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
  linkMs = DEFAULT_T_LINK_MS,
  resolveShardImpl,
  waitForFlagImpl = waitForFlag,
  writeFlagImpl = writeFlag,
  registerExitFlagImpl = fn => process.once('exit', fn),
  backstop = null,
  actions = {
    foreground: runForeground,
    startupPrompt: runStartupPrompt,
  },
} = {}) {
  const source = payload?.source || null;
  const sessionId = typeof payload?.session_id === 'string' && payload.session_id ? payload.session_id : null;
  const sequencerOptions = tmpdir ? { tmpdir } : {};

  try {
    sweepStaleFlags(sequencerOptions);
  } catch { /* best-effort janitor */ }

  const resolve = resolveShardImpl ?? (await import('./shard-registry.js')).resolveShard;
  const resolved = resolve(name, zylosDir ? { zylosDir } : {});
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
      chainLength: resolved.chain.length,
      tailName: resolved.chain.at(-1)?.name,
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
  // A content shard may legitimately wait its ladder deadline for the
  // predecessor and then emit for its full budget. Past position ~12 that
  // exceeds the default backstop, which would kill the shard mid-emit and drop
  // its section without the UNAVAILABLE notice.
  backstop?.extendTo(legacyContentShardBackstopMs(shard.chainIndex, { linkMs, emitBudgetMs }));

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

  const result = await emitShard(shard, payload, emitBudgetMs);
  await outputShard({ shard, total: chain.length, source, sessionId, sequencerOptions, startMs,
    stdout, waitNote, waitExtra, result, writeFlagImpl, registerExitFlagImpl });
}

function unavailable(name, status, error) {
  return {
    status,
    error: String(error?.message || error),
    body: formatSection(
      `${name.toUpperCase()} UNAVAILABLE`,
      `session-start shard "${name}" ${status === 'timeout' ? 'timed out' : 'failed'}: ${error?.message || error}`,
    ),
  };
}

async function emitShard(shard, payload, emitBudgetMs, { keepAlive = false } = {}) {
  const { name } = shard;
  if (emitBudgetMs <= 0) return unavailable(name, 'timeout', 'slot deadline exceeded');
  const controller = new AbortController();
  const deadline = performance.now() + emitBudgetMs;
  try {
    const emit = Promise.resolve().then(() => shard.emit(payload, { deadline, signal: controller.signal }));
    const output = await withTimeout(emit, emitBudgetMs, name, controller, { keepAlive });
    if (keepAlive && performance.now() >= deadline) {
      controller.abort();
      return unavailable(name, 'timeout', 'slot deadline exceeded');
    }
    return { body: output == null ? '' : String(output), status: 'ok' };
  } catch (error) {
    return unavailable(name, /timed out/.test(String(error?.message || error)) ? 'timeout' : 'failed', error);
  }
}

async function outputShard({ shard, total, source, sessionId, sequencerOptions, startMs,
  stdout, waitNote, waitExtra, result, emittedRegistration, writeExitFlag = true,
  registerExitFlagImpl = fn => process.once('exit', fn), writeFlagImpl = writeFlag,
}) {
  const { name } = shard;
  const { body, status, error } = result;
  const header = shardHeader({
    position: shard.chainIndex + 1,
    total,
    name,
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
  if (emittedRegistration) {
    try {
      markShardEmitted(emittedRegistration);
    } catch (error) {
      console.error(`[session-start-orchestrator] cannot mark "${name}" emitted: ${error.message}`);
    }
  }

  // Legacy shard commands and start-prompt still use completion flags.
  // Generated content shards wait for predecessor process exit.
  if (sessionId && writeExitFlag) {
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

function parseSlotArg(argv, name) {
  const index = argv.indexOf('--slot');
  if (index === -1) return null;
  const slot = JSON.parse(Buffer.from(argv[index + 1], 'base64url').toString());
  const validName = new RegExp(`^[a-z0-9][a-z0-9_-]{0,${MAX_SHARD_NAME_LENGTH - 1}}$`);
  const isName = value => typeof value === 'string' && validName.test(value);
  if (!Number.isSafeInteger(slot?.total) || slot.total <= 0) {
    throw new Error('Invalid generated SessionStart chain');
  }
  if (Object.values(SIDE_EFFECT_NAMES).includes(name)) {
    if (slot.predecessor !== null && !isName(slot.predecessor)) {
      throw new Error('Invalid generated SessionStart side effect');
    }
    return slot;
  }
  // A runtime can still hold a previously generated command during upgrade.
  const { predecessors = slot.predecessor === null ? [] : [slot.predecessor], before = slot.index } = slot;
  const budget = normalizeShardBudget(slot.budget);
  if (!isName(name) || !Number.isSafeInteger(slot.index) ||
      slot.index < 0 || slot.index >= slot.total || !budget ||
      !Number.isSafeInteger(before) || before < 0 || before > slot.index ||
      !Array.isArray(predecessors) || predecessors.length > before ||
      (before > 0 && predecessors.length === 0) ||
      new Set(predecessors).size !== predecessors.length ||
      predecessors.some(entry => entry === name || !isName(entry)) ||
      (slot.produce != null && (!Array.isArray(slot.produce) || slot.index !== slot.total - 1 ||
        slot.produce.length !== slot.total || slot.produce.at(-1) !== name ||
        new Set(slot.produce).size !== slot.total || slot.produce.some(entry => !isName(entry))))) {
    throw new Error('Invalid generated SessionStart slot');
  }
  return { ...slot, predecessors, before, budget };
}

async function resolveEmitters(zylosDir) {
  const { buildChain } = await import('./shard-registry.js');
  const { chain, warnings } = buildChain({ zylosDir });
  for (const warning of warnings) {
    console.error(`[session-start-orchestrator] shard declaration warning: ${warning}`);
  }
  return new Map(chain.map(shard => [shard.name, shard]));
}

function emitConfiguredShard(emitters, name, payload, budget) {
  const shard = emitters.get(name);
  return shard ? emitShard(shard, payload, budget, { keepAlive: true })
    : unavailable(name, 'failed', 'shard declaration is missing');
}

async function waitForPredecessors({ directory, source, predecessors, cutoff, onPoll }) {
  const waiting = new Map(predecessors.map(name => [name, 'unregistered']));
  const emittedAt = new Map();
  const releases = [];
  while (waiting.size > 0) {
    onPoll?.();
    const now = Date.now();
    let nextPoll = Math.min(cutoff, now + DEFAULT_POLL_INTERVAL_MS);
    for (const name of waiting.keys()) {
      const request = readShardRequest({ directory, source, name });
      if (!request) {
        waiting.set(name, 'unregistered');
      } else if (shardProcessExited(request)) {
        waiting.delete(name);
      } else if (shardHasEmitted({ directory, source, name, receipt: request.receipt })) {
        waiting.set(name, 'emitted');
        const deadline = emittedAt.get(request.receipt) ?? now + SHARD_EMITTED_EXIT_GRACE_MS;
        emittedAt.set(request.receipt, deadline);
        if (now >= deadline && deadline <= cutoff) {
          releases.push(`gate=grace:${name}`);
          waiting.delete(name);
        } else {
          nextPoll = Math.min(nextPoll, deadline);
        }
      } else {
        waiting.set(name, 'pending');
      }
    }
    if (waiting.size === 0 || Date.now() >= cutoff) break;
    await sleep(Math.max(0, nextPoll - Date.now()));
  }
  for (const [name, state] of waiting) releases.push(`gate=cap:${name}:${state}`);
  return releases.join(':') || 'gate=exit';
}

const priorityShards = [
  CORE_SHARD_NAMES.identity, CORE_SHARD_NAMES.references,
  CORE_SHARD_NAMES.conversations, CORE_SHARD_NAMES.onboarding,
];

async function produceShards(names, payload, { directory, source, computeCutoff, gateCutoff,
  predecessors, emitBudgetMs, zylosDir,
}) {
  const results = new Map();
  const emitters = await resolveEmitters(zylosDir);
  const computeOrder = [
    ...priorityShards.filter(name => names.includes(name)),
    ...names.filter(name => !priorityShards.includes(name)),
  ];
  for (const name of computeOrder) {
    const budget = Math.min(emitBudgetMs, computeCutoff - Date.now());
    results.set(name, budget > 0
      ? await emitConfiguredShard(emitters, name, payload, budget)
      : unavailable(name, 'timeout', 'production deadline exceeded'));
  }
  const tail = names.at(-1);
  const tailResult = results.get(tail);
  results.delete(tail);

  const publishRegistered = () => {
    for (const [name, result] of results) {
      try {
        const request = readShardRequest({ directory, source, name });
        // A retained request may belong to a previous trigger. Keep the
        // result available until the current consumer registers.
        if (!request || shardProcessExited(request)) continue;
        publishShardResult(directory, request, result);
      } catch (error) {
        console.error(`[session-start-orchestrator] cannot publish "${name}": ${error.message}`);
      }
      results.delete(name);
    }
  };
  publishRegistered();
  const waitExtra = await waitForPredecessors({
    directory, source, predecessors, cutoff: gateCutoff, onPoll: publishRegistered,
  });
  return { result: tailResult, waitExtra };
}

async function runGeneratedShard(name, slot, payload, {
  backstop, linkMs = DEFAULT_T_LINK_MS, emitBudgetMs = SHARD_EMIT_BUDGET_MS,
  zylosDir, tmpdir, budgets = STEP_BUDGETS_MS, stdout = process.stdout,
  actions = { foreground: runForeground, startupPrompt: runStartupPrompt },
} = {}) {
  const source = payload?.source || null;
  const sessionId = typeof payload?.session_id === 'string' && payload.session_id ? payload.session_id : null;
  const sequencerOptions = tmpdir ? { tmpdir } : {};
  const startMs = Date.now();
  if (Object.values(SIDE_EFFECT_NAMES).includes(name)) {
    await runShardSideEffect(name, payload, {
      source, sessionId, linkMs, budgets, actions, backstop, sequencerOptions,
      chainLength: slot.total, tailName: slot.predecessor, legacy: false, waitForFlagImpl: waitForFlag,
    });
    return;
  }

  const { index, total, budget, predecessors, before } = slot;
  backstop?.extendTo(contentShardBackstopMs(total, before, { linkMs, emitBudgetMs }));
  const hookStartedAt = backstop?.startedAt ?? startMs;
  const deadlines = contentShardDeadlinesMs(total, before, { linkMs, emitBudgetMs });
  const gateCutoff = hookStartedAt + deadlines.gateMs;
  let directory = null;
  try {
    if (sessionId) directory = shardResultDirectory(sessionId, sequencerOptions);
    if (slot.produce) sweepStaleFlags({ ...sequencerOptions, activeSessionId: sessionId });
  } catch (error) {
    console.error(`[session-start-orchestrator] shard results unavailable: ${error.message}`);
  }

  let result;
  let receipt;
  let waitExtra = 'wait=none';
  try {
    if (!directory) {
      const emitters = await resolveEmitters(zylosDir);
      result = await emitConfiguredShard(emitters, name, payload, emitBudgetMs);
    } else if (slot.produce) {
      ({ result, waitExtra } = await produceShards(slot.produce, payload, {
        directory, source, predecessors, computeCutoff: hookStartedAt + deadlines.computeMs,
        gateCutoff, emitBudgetMs, zylosDir,
      }));
    } else {
      ({ result, receipt } = await consumeShardResult({
        directory, source, name, cutoff: hookStartedAt + deadlines.resultMs,
      }));
    }
  } catch (error) {
    result = unavailable(name, 'failed', error);
  }

  if (directory && !slot.produce) {
    try {
      waitExtra = await waitForPredecessors({ directory, source, predecessors, cutoff: gateCutoff });
    } catch (error) {
      console.error(`[session-start-orchestrator] cannot check predecessors of "${name}": ${error.message}`);
    }
  }
  await outputShard({
    shard: { name, chainIndex: index, budget }, total, source,
    sessionId, sequencerOptions, startMs, stdout, writeExitFlag: Boolean(slot.produce),
    waitExtra,
    emittedRegistration: receipt ? { directory, source, name, receipt } : null,
    result: result ?? unavailable(name, 'timeout', 'slot deadline exceeded'),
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
  const slot = parseSlotArg(process.argv.slice(2), shardName);
  if (!slot) {
    await runShardProcess(shardName);
    return;
  }
  const isContent = !Object.values(SIDE_EFFECT_NAMES).includes(shardName);
  const backstop = installProcessBackstop();
  const readStartedAt = Date.now();
  let timeoutDiagnostic;
  try {
    const payload = await readStdinPayload({
      ...(isContent ? { timeoutMs: SHARD_PAYLOAD_TIMEOUT_MS } : {}),
      onTimeout() {
        timeoutDiagnostic = logStep({
          name: `shard-${shardName}-payload`,
          status: 'timeout',
          durationMs: Date.now() - readStartedAt,
          extra: slot.produce ? 'role=producer' : undefined,
        });
      },
    });
    await runGeneratedShard(shardName, slot, payload, { backstop });
  } catch (error) {
    console.error(`[session-start-orchestrator] fatal: ${error?.stack || error?.message || error}`);
  } finally {
    if (timeoutDiagnostic) await timeoutDiagnostic;
    if (isContent) {
      // Close the hook after writing stdout, even if an emitter left active handles.
      process.exit(0);
    }
  }
}

if (isMainModule(import.meta.url)) {
  main().catch((error) => {
    console.error(`[session-start-orchestrator] fatal: ${error?.stack || error?.message || error}`);
    process.exitCode = 0;
  });
}
