#!/usr/bin/env node
/**
 * Sync settings.json hooks to installed settings.
 *
 * Compares desired runtime hooks with installed hooks by script path:
 * - Missing hooks → add
 * - Modified hooks → update (command, timeout)
 * - Removed hooks (core skills only) → remove
 * - User hooks (non-core skills) → preserve
 *
 * Called from postinstall.js and from self-upgrade step 8 (which shells
 * out to the newly installed copy of this script).
 *
 * Usage:
 *   node sync-settings-hooks.js           # Sync hooks
 *   node sync-settings-hooks.js --dry-run # Show what would change
 */

import { instructionAssetPaths } from './runtime/shared/instruction-paths.js';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { randomBytes } from 'node:crypto';
import { hookScriptKey, hookScriptBaseKey, HOOK_ENTRY_SCRIPT } from './hook-utils.js';
import { getRuntime, runtimeDisplayName, SUPPORTED_RUNTIMES } from './runtime/index.js';
import {
  SIDE_EFFECT_NAMES,
  buildChain,
} from '../../skills/activity-monitor/scripts/shard-registry.js';
import {
  DEFAULT_TOTAL_BUDGET_MS,
  SHARD_EMIT_BUDGET_MS,
  STEP_BUDGETS_MS,
} from '../../skills/activity-monitor/scripts/session-start-orchestrator.js';
import { ladderDeadlineMs } from '../../skills/activity-monitor/scripts/shard-sequencer.js';

const ZYLOS_DIR = path.resolve(process.env.ZYLOS_DIR || path.join(os.homedir(), 'zylos'));
const ASSEMBLER_TIMEOUT_SECONDS = 20;

// Remove retired hook paths only after the minimum supported upgrade version has removed them from settings.
export const CORE_MANAGED_HOOKS = new Set([
  'skills/activity-monitor/scripts/context-monitor.js',
  'skills/activity-monitor/scripts/hook-activity.js',
  'skills/activity-monitor/scripts/hook-health.js',
  'skills/activity-monitor/scripts/hook-auth-prompt.js',
  'skills/activity-monitor/scripts/session-start-orchestrator.js',
]);

export function isCoreManaged(hook, { zylosDir = ZYLOS_DIR } = {}) {
  // Every shard variant resolves to the same core-managed script.
  if (!hook || hook.type !== 'command') return false;
  const key = hookScriptBaseKey(hook.command);
  return CORE_MANAGED_HOOKS.has(key)
    || key === path.resolve(zylosDir, '.zylos', 'instructions', 'assembler.mjs').replaceAll('\\', '/');
}

/**
 * Every core hook runs through the hook entry, which lets only the run's pane
 * main process reach the target script. `exec` replaces the runtime's shell,
 * so the entry's parent is the runtime itself.
 */
export function hookEntryCommand(targetPath, zylosDir = ZYLOS_DIR, { quote = false } = {}) {
  const entry = path.resolve(zylosDir, '.claude', HOOK_ENTRY_SCRIPT);
  const word = value => quote ? JSON.stringify(value) : value;
  return `exec node ${word(entry)} ${word(targetPath)}`;
}

export function zylosClaudeScript(relativePath, zylosDir = ZYLOS_DIR) {
  return hookEntryCommand(path.resolve(zylosDir, '.claude', relativePath), zylosDir);
}

export function commandHook(relativePath, options = {}, zylosDir = ZYLOS_DIR) {
  return {
    type: 'command',
    command: zylosClaudeScript(relativePath, zylosDir),
    ...options,
  };
}

/**
 * Temporary Claude timeout bound for the full shard budget and READY
 * publication. Once #2046 lands, use its exported budget helper and remove
 * the local backstop margin and grace constants.
 */
function claudeShardHookTimeoutSeconds(chainLength) {
  const START_PROMPT_BACKSTOP_MARGIN_MS = 1_000;
  const EXIT_CRITICAL_GRACE_MS = 2_000;
  const CLAUDE_HOOK_CLEANUP_MARGIN_MS = 3_000;
  const lastContentBudgetMs = ladderDeadlineMs(chainLength - 1) + SHARD_EMIT_BUDGET_MS;
  const startPromptBudgetMs = Math.max(
    DEFAULT_TOTAL_BUDGET_MS,
    ladderDeadlineMs(chainLength) + STEP_BUDGETS_MS.startupPrompt + START_PROMPT_BACKSTOP_MARGIN_MS,
  ) + EXIT_CRITICAL_GRACE_MS;
  return Math.ceil(
    (Math.max(lastContentBudgetMs, startPromptBudgetMs) + CLAUDE_HOOK_CLEANUP_MARGIN_MS) / 1_000,
  );
}

/**
 * One SessionStart hook command per injection shard (plus the two
 * side-effect steps), all running the orchestrator script with distinct
 * `--shard` args. Chain membership and order come from the shard registry:
 * Core shards, any legacy shards declared under ~/zylos/.zylos/shards.d/,
 * then the shard for hooks declared in component manifests.
 */
export function desiredSessionStartHooks({
  zylosDir = ZYLOS_DIR,
  existsSync = fs.existsSync,
} = {}) {
  const { chain } = buildChain({ zylosDir });
  const names = [
    ...chain.map(shard => shard.name),
    SIDE_EFFECT_NAMES.foreground,
    SIDE_EFFECT_NAMES.startPrompt,
  ];
  const orchestrator = zylosClaudeScript('skills/activity-monitor/scripts/session-start-orchestrator.js', zylosDir);
  const { assemblerPath } = instructionAssetPaths({ zylosDir });
  const assemblerHook = canonicalAssemblerEntry({ zylosDir });
  const shardTimeoutSeconds = claudeShardHookTimeoutSeconds(chain.length);
  const hooks = names.map(name => ({
    type: 'command',
    command: `${orchestrator} --shard ${name}`,
    timeout: shardTimeoutSeconds,
  }));
  // postinstall can run before `zylos init` materializes the assembler.
  // Do not publish a hook that cannot execute; init syncs again after deploy.
  return existsSync(assemblerPath) ? [assemblerHook, ...hooks] : hooks;
}

export function canonicalAssemblerEntry({ zylosDir = ZYLOS_DIR } = {}) {
  const root = path.resolve(zylosDir);
  const { assemblerPath, instructionsDir, markerPath, userPath } = instructionAssetPaths({ zylosDir: root });
  return {
    type: 'command',
    command: [
      hookEntryCommand(assemblerPath, root, { quote: true }),
      '--marker', JSON.stringify(markerPath),
      '--system', JSON.stringify(path.join(instructionsDir, 'claude-system.md')),
      '--user', JSON.stringify(userPath),
      '--output', JSON.stringify(path.join(root, 'CLAUDE.md')),
    ].join(' '),
    timeout: ASSEMBLER_TIMEOUT_SECONDS,
  };
}

/**
 * Pure in-memory seam owned by the canonical hook generator. It only creates
 * or repairs the three assembler entries; callers own schema preflight,
 * anomaly refusal, ordering and persistence.
 */
export function reconcileAssemblerEntries(settings, { zylosDir = ZYLOS_DIR } = {}) {
  const canonical = canonicalAssemblerEntry({ zylosDir });
  const canonicalKey = hookScriptKey(canonical.command);
  if (!settings.hooks) settings.hooks = {};
  if (!settings.hooks.SessionStart) settings.hooks.SessionStart = [];
  let changed = false;
  for (const matcher of ['startup', 'clear', 'compact']) {
    let group = settings.hooks.SessionStart.find(item => (item.matcher ?? '') === matcher);
    if (!group) {
      group = { matcher, hooks: [] };
      settings.hooks.SessionStart.push(group);
      changed = true;
    }
    if (!group.hooks) {
      group.hooks = [];
      changed = true;
    }
    const entry = group.hooks.find(hook => (
      typeof hook.command === 'string' && hookScriptKey(hook.command) === canonicalKey
    ));
    if (!entry) {
      group.hooks.push({ ...canonical });
      changed = true;
      continue;
    }
    if (entry.command !== canonical.command) {
      entry.command = canonical.command;
      changed = true;
    }
    if (entry.timeout !== canonical.timeout) {
      entry.timeout = canonical.timeout;
      changed = true;
    }
  }
  return { settings, changed };
}

/** Generation is separate from restart submission so upgrade can call it after its deadline gate. */
export async function enqueueRestartIfNeeded({
  zylosDir = ZYLOS_DIR,
  log = console.log,
  errorLog = console.error,
  submitRestart = async (...args) => (await import('./am-sock-client.js')).submit(...args),
  lookupRestart = async (...args) => (await import('./am-sock-client.js')).lookupRestartRequest(...args),
  now = Date.now,
  requestId = () => `upgrade-${now()}-${randomBytes(6).toString('hex')}`,
  deadlineAt,
} = {}) {
  const deadline = deadlineAt ?? now() + 10000;
  try {
    if (!Number.isSafeInteger(deadline)) throw Object.assign(new Error('Invalid restart deadline'), { code: 'INVALID_INPUT' });
    if (now() >= deadline) {
      errorLog('Settings hooks: restart not submitted: deadline_exceeded');
      return { submitted: false, code: 'deadline_exceeded', sent: false, category: 'T', persisted: [] };
    }
    const request = { version: 1, type: 'restart_all', requestId: requestId(), reason: 'upgrade' };
    const outcome = await submitRestart(request, { deadlineAt: deadline, replyMaxMs: 10000,
      socketPath: path.join(zylosDir, 'activity-monitor', 'am.sock') });
    const kind = outcome.kind;
    if (['accepted', 'rejected'].includes(kind)) {
      if (kind === 'accepted') {
        log(`Settings hooks: restart ${outcome.reply.result} (${outcome.reply.runCount} runs); readiness is not confirmed.`);
        return { submitted: true, requestId: request.requestId, result: outcome.reply.result, runCount: outcome.reply.runCount };
      } else {
        const code = outcome.reply.code;
        errorLog(`Settings hooks: restart rejected: ${code}`);
        return { submitted: false, requestId: request.requestId, code, sent: true,
          category: ['manual_restart_pending', 'entry_not_open'].includes(code) ? 'T' : 'R', persisted: [] };
      }
    }
    if (outcome?.sent === false && ['connect_failed', 'deadline_exceeded'].includes(kind)) {
      errorLog(`Settings hooks: restart not submitted: ${kind}`);
      return { submitted: false, requestId: request.requestId, code: kind, sent: false, category: 'T', persisted: [] };
    }
    let lookup = 'unknown';
    try { lookup = await lookupRestart(request.requestId, { deadlineAt: deadline }); }
    catch { /* Preserve uncertainty when the readback itself fails. */ }
    errorLog(`Settings hooks: restart result uncertain (${kind || 'invalid_reply'}); lookup: ${lookup}; no resubmission.`);
    return { submitted: ['accepted', 'done'].includes(lookup) ? true : null,
      requestId: request.requestId, code: kind || 'invalid_reply', sent: true, category: 'U', persisted: null, lookup };
  } catch (error) {
    errorLog(`Settings hooks: restart not enqueued: ${error.code || 'ERROR'}: ${error.message}`);
    return { submitted: false, code: error.code || 'ERROR' };
  }

}

export async function syncRuntimeHooks(options = {}) {
  const log = options.log ?? console.log;
  const runtimes = await Promise.all(SUPPORTED_RUNTIMES.map(getRuntime));
  const reports = [];
  let aborted = false;
  for (const rt of runtimes.filter(rt => rt.hooks.syncPolicy === 'always')) {
    const report = await rt.hooks.sync(options);
    if (report.abort) {
      aborted = true;
      break;
    }
    reports.push([rt.id, report]);
  }

  let result;
  if (!aborted) {
    const entries = Object.fromEntries(reports.map(([id, report]) => [id, report.entry]));
    const changed = reports.some(([, report]) => report.changed);
    const restart = reports.some(([, report]) => report.restart);
    if (!changed) {
      log('Settings hooks: all up to date (no changes).');
      result = { ...entries, changed: false };
    } else if (options.dryRun) {
      const fragments = reports.map(([, report]) => report.fragments.dryRun).join('');
      log(`Settings hooks (dry run): ${fragments}.`);
      result = { ...entries, changed: true };
    } else {
      for (const [, report] of reports) {
        const committed = await report.commit?.();
        if (committed) report.fragments.done = committed.done;
      }
      if (!restart) {
        const fragments = reports.map(([, report]) => report.fragments.upToDate).filter(Boolean).join('; ');
        log(`Settings hooks: all up to date; ${fragments}.`);
      } else {
        const fragments = reports.map(([, report]) => report.fragments.done).join('');
        log(`Settings hooks: ${fragments}.`);
      }
      result = { ...entries, changed: restart };
    }
  }

  for (const rt of runtimes.filter(rt => rt.hooks.syncPolicy === 'opted-in')) {
    let entry = { changed: false };
    if (rt.hooks.optedIn({ home: undefined })) {
      try {
        entry = await rt.hooks.sync({ zylosDir: options.zylosDir || ZYLOS_DIR, dryRun: options.dryRun || false });
      } catch (error) {
        entry.error = { code: error.code || 'AGY_CONFIG_SYNC_FAILED', message: error.message };
        console.error(`${runtimeDisplayName(rt.id)} configuration: ${entry.error.message}`);
      }
    }
    if (result) result[rt.id] = entry;
  }
  return result;
}

export async function main(argv = process.argv.slice(2)) {
  const dryRun = argv.includes('--dry-run');
  const result = await syncRuntimeHooks({ dryRun });
  if (!dryRun && result?.changed) await enqueueRestartIfNeeded();
}
