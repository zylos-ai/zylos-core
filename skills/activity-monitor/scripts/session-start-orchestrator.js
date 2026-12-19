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
import { SIDE_EFFECT_NAMES, MAX_SHARD_NAME_LENGTH, normalizeShardBudget } from './shard-declaration.js';
import {
  consumeShardResult, publishShardResult, readShardRequest, shardProcessExited, shardResultDirectory,
} from './shard-results.js';
import {
  DEFAULT_POLL_INTERVAL_MS,
  ladderDeadlineMs,
  perUserSuffix,
  sweepStaleFlags,
  tLinkMs,
  waitForFlag,
  writeFlag,
} from './shard-sequencer.js';
import { exitCriticalInFlight } from './exit-guard.js';
import {
  DEFAULT_TOTAL_BUDGET_MS,
  EXIT_CRITICAL_GRACE_MS,
  SHARD_EMIT_BUDGET_MS,
  STARTUP_PROMPT_BUDGET_MS,
  contentShardBackstopMs,
  startPromptBackstopMs,
} from './startup-clock.js';

// Every startup deadline is derived from the chain length in startup-clock.js.
export {
  DEFAULT_TOTAL_BUDGET_MS,
  EXIT_CRITICAL_GRACE_MS,
  SHARD_EMIT_BUDGET_MS,
  contentShardBackstopMs,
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
  backstop?.extendTo(startPromptBackstopMs(chainLength, { linkMs, budgets }));
  let waitExtra = '';
  if (tailName && sessionId) {
    const wait = await waitForFlagImpl(sessionId, tailName, {
      deadlineMs: ladderDeadlineMs(chainLength, linkMs),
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
  backstop?.extendTo(contentShardBackstopMs(shard.chainIndex, { linkMs, emitBudgetMs }));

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
  stdout, waitNote, waitExtra, result, writeExitFlag = true,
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

  // Legacy shard commands and start-prompt still use completion flags.
  // Generated consumers are sequenced by the producer via process exit.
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
  if (!Number.isSafeInteger(slot.total) || slot.total <= 0 ||
      (slot.predecessor !== null && !validName.test(slot.predecessor))) {
    throw new Error('Invalid generated SessionStart chain');
  }
  if (Object.values(SIDE_EFFECT_NAMES).includes(name)) return slot;
  const budget = normalizeShardBudget(slot.budget);
  if (!validName.test(name) || !Number.isSafeInteger(slot.index) ||
      slot.index < 0 || slot.index >= slot.total || !budget ||
      (slot.produce && (!Array.isArray(slot.produce) || slot.index !== slot.total - 1 ||
        slot.produce.length !== slot.total || slot.produce.at(-1) !== name ||
        slot.produce.some(entry => !validName.test(entry))))) {
    throw new Error('Invalid generated SessionStart slot');
  }
  return { ...slot, budget };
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

async function produceShards(names, payload, { directory, source, slotCutoff, tailWaitCutoff, emitBudgetMs, zylosDir }) {
  const pending = new Map();
  const publishedTo = new Map();
  const requestFor = name => readShardRequest({ directory, source, name });
  const predecessorFinished = (index, cutoff, missingCutoff) => {
    if (index === 0 || Date.now() >= cutoff) return true;
    const name = names[index - 1];
    const request = publishedTo.get(name) ?? requestFor(name);
    return request ? shardProcessExited(request) : Date.now() >= missingCutoff;
  };
  const flush = () => {
    for (const [index, result] of pending) {
      const name = names[index];
      const cutoff = slotCutoff(index);
      try {
        if (Date.now() >= cutoff) {
          pending.delete(index);
          continue;
        }
        // Reserve time for the producer and consumer poll loops when a
        // predecessor is still alive near the successor's deadline.
        const exitCutoff = cutoff - 2 * DEFAULT_POLL_INTERVAL_MS;
        if (!predecessorFinished(index, exitCutoff, slotCutoff(index - 1))) continue;
        const request = requestFor(name);
        if (!request || shardProcessExited(request)) continue;
        publishShardResult(directory, request, result);
        publishedTo.set(name, request);
        pending.delete(index);
      } catch (error) {
        console.error(`[session-start-orchestrator] cannot publish "${name}": ${error.message}`);
        pending.delete(index);
      }
    }
  };
  const timer = setInterval(flush, DEFAULT_POLL_INTERVAL_MS);
  timer.unref();
  try {
    const emitters = await resolveEmitters(zylosDir);
    for (const [index, name] of names.entries()) {
      const cutoff = slotCutoff(index);
      const budget = Math.min(emitBudgetMs, cutoff - Date.now());
      const result = await emitConfiguredShard(emitters, name, payload, budget);
      if (index === names.length - 1) {
        // Preserve the existing fail-open deadline when the tail's direct
        // predecessor never registered, so the tail can signal start-prompt.
        const missingCutoff = Math.min(slotCutoff(index - 1), tailWaitCutoff);
        for (;;) {
          flush();
          if (predecessorFinished(index, cutoff, missingCutoff)) return result;
          await sleep(Math.min(DEFAULT_POLL_INTERVAL_MS, Math.max(0, cutoff - Date.now())));
        }
      }
      pending.set(index, result);
      flush();
    }
  } finally {
    clearInterval(timer);
  }
}

async function runGeneratedShard(name, slot, payload, {
  backstop, linkMs = tLinkMs(), emitBudgetMs = SHARD_EMIT_BUDGET_MS,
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
      chainLength: slot.total, tailName: slot.predecessor, waitForFlagImpl: waitForFlag,
    });
    return;
  }

  const { index, total, budget } = slot;
  backstop?.extendTo(contentShardBackstopMs(index, { linkMs, emitBudgetMs }));
  // The runtime has already started Node and delivered the hook payload.
  // Start the content ladder here, where the legacy hooks started waiting.
  const ladderCutoff = position => startMs + ladderDeadlineMs(position, linkMs);
  const slotCutoff = position => ladderCutoff(position) + emitBudgetMs;
  let directory = null;
  try {
    if (sessionId) directory = shardResultDirectory(sessionId, sequencerOptions);
    if (slot.produce) sweepStaleFlags({ ...sequencerOptions, activeSessionId: sessionId });
  } catch (error) {
    console.error(`[session-start-orchestrator] shard results unavailable: ${error.message}`);
  }

  let result;
  try {
    if (!directory) {
      const emitters = await resolveEmitters(zylosDir);
      result = await emitConfiguredShard(emitters, name, payload, Math.min(emitBudgetMs, slotCutoff(index) - Date.now()));
    } else if (slot.produce) {
      result = await produceShards(slot.produce, payload, {
        directory, source, slotCutoff, tailWaitCutoff: ladderCutoff(index), emitBudgetMs, zylosDir,
      });
    } else {
      result = await consumeShardResult({ directory, source, name, cutoff: slotCutoff(index) });
    }
  } catch (error) {
    result = unavailable(name, 'failed', error);
  }

  await outputShard({
    shard: { name, chainIndex: index, budget }, total, source,
    sessionId, sequencerOptions, startMs, stdout, writeExitFlag: Boolean(slot.produce),
    waitExtra: 'wait=none',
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
