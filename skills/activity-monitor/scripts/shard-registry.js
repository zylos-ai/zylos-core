/**
 * Session-start shard registry: chain membership, order, emitters and output budgets.
 * Authoritative component contract, timing limits and lifecycle instructions:
 * ../references/session-start-shards.md
 *
 * Consumed by session-start-orchestrator.js, c4-session-init.js,
 * sync-runtime-hooks.js and the Codex runtime hook module.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Per-shard output budget. Dual limit:
 * - maxChars: Claude Code persists hook stdout above 10,000 characters,
 *   leaving only a ~2KB preview in context.
 * - maxTokens: Codex elides hook output above its per-hook token cap
 *   (keeps exactly 2,469 tokens on codex-cli 0.142.0, measured across
 *   ASCII/CJK/mixed inputs); 2,200 leaves headroom. Estimated with the
 *   ascii/4 + non-ascii/1.3 heuristic: 11,000 lorem chars measured as
 *   2,750 tokens (4.0 chars/token) and 8,000 CJK chars as 5,970 tokens
 *   (~1.34 chars/token), so 1.3 keeps the estimate on the safe side of
 *   common CJK. Re-verify against the cap when codex-cli upgrades.
 */
export const DEFAULT_SHARD_BUDGET = Object.freeze({ maxChars: 10_000, maxTokens: 2_200 });
export const COMPONENT_ORDER_MIN = 10;

export const MAX_SHARD_NAME_LENGTH = 32;
const SHARD_NAME_RE = new RegExp(`^[a-z0-9][a-z0-9_-]{0,${MAX_SHARD_NAME_LENGTH - 1}}$`);

export const SIDE_EFFECT_NAMES = Object.freeze({
  foreground: 'fg',
  startPrompt: 'start-prompt',
});
const COMPONENT_HOOK_SHARD = 'component-hooks';

export const CORE_SHARDS = Object.freeze([
  {
    name: 'identity',
    order: 1,
    emit: async payload =>
      (await import('../../zylos-memory/scripts/session-start-inject.js')).emitMemoryPart('identity', payload),
  },
  {
    // Deployment/user-provided standing directives — reads
    // ~/zylos/custom-hooks/session-start/*.md at every session start. Sits right
    // after identity so custom directives frame everything downstream.
    name: 'custom',
    order: 2,
    emit: async () =>
      (await import('./emit-custom-inject.js')).emitCustomInject(),
  },
  {
    name: 'references',
    order: 3,
    emit: async payload =>
      (await import('../../zylos-memory/scripts/session-start-inject.js')).emitMemoryPart('references', payload),
  },
  {
    // Passes the shard budget so the emitter packs whole messages
    // newest-first instead of ever falling back to the generic tail-trim +
    // spill (which would cut the newest messages of the chronological text).
    name: 'c4-conversations',
    order: 4,
    emit: async payload =>
      (await import('../../comm-bridge/scripts/c4-session-init.js')).emitC4Conversations(payload, DEFAULT_SHARD_BUDGET),
  },
  {
    name: 'onboarding',
    order: 5,
    emit: async () => {
      if (!fs.existsSync(path.join(defaultZylosDir(), '.zylos', 'onboarding-pending'))) return '';
      const { resolveCoreConfigModule } = await import('../../comm-bridge/scripts/core-config-loader.js');
      const packageRoot = path.resolve(path.dirname(resolveCoreConfigModule()), '../..');
      return fs.readFileSync(path.join(packageRoot, 'templates', 'onboarding.md'), 'utf8');
    },
  },
].map(Object.freeze));

const RESERVED_NAMES = new Set([
  ...CORE_SHARDS.map(shard => shard.name),
  SIDE_EFFECT_NAMES.foreground,
  SIDE_EFFECT_NAMES.startPrompt,
  COMPONENT_HOOK_SHARD,
]);

export function defaultZylosDir(env = process.env) {
  return path.resolve(env.ZYLOS_DIR || path.join(os.homedir(), 'zylos'));
}

export function shardsDeclarationDir(zylosDir = defaultZylosDir()) {
  return path.join(zylosDir, '.zylos', 'shards.d');
}

function normalizedClaudeRoot(zylosDir) {
  return `${path.resolve(zylosDir, '.claude').replaceAll('\\', '/').replace(/\/+$/, '')}/`;
}

function validateBudget(budget) {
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

function validateDeclaration(raw, { zylosDir, takenNames }) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: 'declaration must be a JSON object' };
  }
  const name = raw.name;
  if (typeof name !== 'string' || !SHARD_NAME_RE.test(name)) {
    return { error: `invalid shard name ${JSON.stringify(raw.name)}` };
  }
  if (RESERVED_NAMES.has(name)) {
    return { error: `shard name "${name}" is reserved for core shards` };
  }
  if (takenNames.has(name)) {
    return { error: `duplicate shard name "${name}"` };
  }
  if (!Number.isInteger(raw.order) || raw.order < COMPONENT_ORDER_MIN) {
    return { error: `shard "${name}" order must be an integer >= ${COMPONENT_ORDER_MIN}` };
  }
  if (typeof raw.emitter !== 'string' || !raw.emitter.trim()) {
    return { error: `shard "${name}" is missing an emitter path` };
  }

  const claudeRoot = normalizedClaudeRoot(zylosDir);
  const emitterPath = path.isAbsolute(raw.emitter)
    ? path.resolve(raw.emitter)
    : path.resolve(zylosDir, '.claude', raw.emitter);
  if (!`${emitterPath.replaceAll('\\', '/')}`.startsWith(claudeRoot)) {
    return { error: `shard "${name}" emitter must live under ${claudeRoot}` };
  }

  const budget = validateBudget(raw.budget);
  if (!budget) {
    return { error: `shard "${name}" has an invalid budget` };
  }

  return {
    declaration: { name, order: raw.order, emitterPath, budget },
  };
}

export function legacyComponentHook(shard, root) {
  const skills = path.join(root, '.claude', 'skills');
  const [component, ...parts] = path.relative(skills, shard.emitterPath).split(path.sep);
  if (!/^[a-z0-9][a-z0-9._-]{0,95}$/.test(component) || !parts.length || parts.includes('node_modules')) return null;
  return { component, event: 'session_start', hookId: shard.name, entry: parts.join('/'), timeoutMs: 5000,
    directory: path.join(skills, component), legacy: { name: shard.name, order: shard.order, budget: shard.budget } };
}

export function removeLegacyComponentShards(root, component) {
  const { declarations } = loadComponentShardDeclarations({ zylosDir: root, includeDuplicates: true });
  for (const shard of declarations) {
    if (legacyComponentHook(shard, root)?.component === component) {
      try {
        fs.unlinkSync(path.join(shardsDeclarationDir(root), shard.file));
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
  }
}

/**
 * Load component shard declarations from <zylosDir>/.zylos/shards.d/*.json.
 * Invalid declarations are skipped (collected in `warnings`), never fatal —
 * a malformed component file must not break session start or hook sync.
 */
export function loadComponentShardDeclarations({ zylosDir = defaultZylosDir(), includeDuplicates = false } = {}) {
  const dir = shardsDeclarationDir(zylosDir);
  const declarations = [];
  const warnings = [];
  let files = [];
  try {
    files = fs.readdirSync(dir).filter(name => name.endsWith('.json')).sort();
  } catch {
    return { declarations, warnings };
  }

  const takenNames = new Set();
  for (const file of files) {
    const filePath = path.join(dir, file);
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (error) {
      warnings.push(`${file}: unreadable declaration (${error.message})`);
      continue;
    }
    const result = validateDeclaration(raw, { zylosDir, takenNames: includeDuplicates ? new Set() : takenNames });
    if (result.error) {
      warnings.push(`${file}: ${result.error}`);
      continue;
    }
    if (Object.hasOwn(raw, 'claimHooks')) {
      warnings.push(`${file}: claimHooks is ignored and no longer removes legacy hooks; the component must remove its old SessionStart hooks in post-upgrade`);
    }
    takenNames.add(result.declaration.name);
    declarations.push({ ...result.declaration, file });
  }

  declarations.sort((a, b) => a.order - b.order || a.name.localeCompare(b.name));
  return { declarations, warnings };
}

async function emitComponentShard(declaration, payload, root) {
  const hook = legacyComponentHook(declaration, root);
  if (!hook || !fs.existsSync(hook.directory)) return '';
  try {
    const { emitComponentHook } = await import('./component-session-start.js');
    return await emitComponentHook(root, hook, payload);
  } catch (error) {
    console.error(`[session-start] ${hook.component}: ${error.code ?? 'HOOK_EXEC_FAILED'} ${error.message}`);
    return '';
  }
}

/**
 * Build the injection chain: core shards followed by registered component
 * shards, each annotated with its 0-based chainIndex. The chain length N is
 * decided at runtime from this result — headers ([k/N]) and the start-prompt
 * chain-tail wait both derive from it, never from a hardcoded count.
 */
export function buildChain({ zylosDir = defaultZylosDir() } = {}) {
  const { declarations, warnings } = loadComponentShardDeclarations({ zylosDir });
  const chain = [
    ...CORE_SHARDS.map(shard => ({ ...shard, budget: { ...DEFAULT_SHARD_BUDGET }, source: 'core' })),
    ...declarations.map(declaration => ({
      name: declaration.name,
      order: declaration.order,
      budget: declaration.budget,
      source: 'component',
      emit: payload => emitComponentShard(declaration, payload, zylosDir),
    })),
    {
      name: COMPONENT_HOOK_SHARD,
      budget: { ...DEFAULT_SHARD_BUDGET },
      source: 'component',
      emit: async payload =>
        (await import('./component-session-start.js')).emitRegisteredComponentHooks(zylosDir, payload),
    },
  ].map((shard, index) => ({ ...shard, chainIndex: index }));
  return { chain, warnings };
}

/**
 * Resolve a --shard argument to either a content shard (with chain position)
 * or a side-effect step. Returns null for unknown names.
 */
export function resolveShard(name, { zylosDir = defaultZylosDir() } = {}) {
  const { chain, warnings } = buildChain({ zylosDir });
  if (name === SIDE_EFFECT_NAMES.foreground || name === SIDE_EFFECT_NAMES.startPrompt) {
    return { kind: 'side-effect', name, chain, warnings };
  }
  const shard = chain.find(entry => entry.name === name);
  if (!shard) return null;
  return { kind: 'content', shard, chain, warnings };
}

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
